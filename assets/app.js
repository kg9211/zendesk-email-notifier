/* 0.4.0 — coordinated polling; short transient retries; no backend/extension. */
(() => {
  'use strict';
  const VERSION = '0.4.0';
  const VIEW_ID = '6971343069460';
  const INTERVAL = 15000;
  const LEASE_MS = 35000;
  const CHANNELS = new Set(['email', 'mail', 'closed_ticket']);
  const ACTIVE = new Set(['new', 'open', 'pending', 'hold']);
  const TAB = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  const client = ZAFClient.init();
  let agentId, cacheKey, stateKey, logKey, audio, timer, dueAt = null;
  let busy = false, exiting = false, storageOK = true, memoryState = null, eventSeq = 0;
  let seen = new Set(), events = [], stateSnapshot = null, fence = null;
  let lastStart = null, lastListAt = null, lastIds = new Set(), deferredWake = false;

  function log(event, details = {}, level = 'info') {
    const entry = { id: TAB + ':' + (++eventSeq), at: new Date().toISOString(), tab: TAB, event,
      frameVisibility: document.visibilityState, ...details };
    events.push(entry);
    if (events.length > 2000) events.splice(0, events.length - 2000);
    console[level]('[EmailNotifier]', event, entry);
  }
  function disableStorage(error) {
    if (!storageOK) return;
    storageOK = false;
    log('storage-unavailable: single-tab mode required', { message: error.message }, 'warn');
  }
  function getJSON(key, fallback) {
    if (!storageOK) return fallback;
    try {
      const value = localStorage.getItem(key);
      return value ? JSON.parse(value) : fallback;
    } catch (error) { disableStorage(error); return fallback; }
  }
  function putJSON(key, value) {
    if (!storageOK) return;
    try { localStorage.setItem(key, JSON.stringify(value)); }
    catch (error) { disableStorage(error); }
  }
  function freshState() {
    return { version: VERSION, owner: null, epoch: 0, leaseUntil: 0,
      nextPollAt: 0, notBefore: 0, failures: 0, baselineReady: false,
      lastAttemptAt: 0, lastSuccessAt: null, stopped: null, pending: [] };
  }
  function readState() {
    let state = getJSON(stateKey, memoryState);
    if (!state || state.version !== VERSION || !Array.isArray(state.pending) ||
        !Number.isFinite(state.epoch) || !Number.isFinite(state.nextPollAt) ||
        !Number.isFinite(state.notBefore) || !Number.isFinite(state.leaseUntil)) state = freshState();
    memoryState = state;
    return state;
  }
  function writeState(state) {
    memoryState = state;
    stateSnapshot = JSON.parse(JSON.stringify(state));
    putJSON(stateKey, state);
  }
  // Locks protect short state transactions only, never a network request or timer.
  async function transaction(fn) {
    const run = () => { const state = readState(); const result = fn(state); writeState(state); return result; };
    if (storageOK && navigator.locks && navigator.locks.request) {
      return navigator.locks.request(stateKey + ':mutex', { ifAvailable: true }, lock =>
        lock ? run() : { kind: 'locked' });
    }
    return run(); // LocalStorage alone is not a strict cross-tab mutex; use one tab in this mode.
  }
  async function saveLogs() {
    if (!logKey) return;
    const merge = () => {
      const old = getJSON(logKey, []);
      const combined = new Map();
      for (const entry of [...(Array.isArray(old) ? old : []), ...events]) if (entry.id) combined.set(entry.id, entry);
      events = [...combined.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(-2000);
      putJSON(logKey, events);
    };
    if (storageOK && navigator.locks && navigator.locks.request) {
      await navigator.locks.request(logKey + ':mutex', { ifAvailable: true }, lock => { if (lock) merge(); });
    } else merge();
  }
  function owns(state, token) {
    return !exiting && state.owner === TAB && state.epoch === token && state.leaseUntil > Date.now();
  }
  function stillOwns(token) { return owns(readState(), token); }
  function errorStatus(error) { return Number(error.status || error.statusCode || 0); }
  function retryAfter(error) {
    try {
      const headers = error.responseHeaders || {};
      const raw = typeof error.getResponseHeader === 'function' ? error.getResponseHeader('Retry-After') :
        typeof headers === 'string' ? (headers.match(/retry-after:\s*([^\r\n]+)/i) || [])[1] :
          headers['retry-after'] || headers['Retry-After'];
      if (raw == null || raw === '') return 0;
      const seconds = Number(raw);
      if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
      const date = Date.parse(raw);
      return Number.isFinite(date) ? Math.max(0, date - Date.now()) : 0;
    } catch (_) { return 0; }
  }
  async function request(url, timeoutMs = 12000) {
    let deadline;
    const started = Date.now();
    log('api-request', { url });
    try {
      const result = await Promise.race([
        client.request({ url, type: 'GET', dataType: 'json', autoRetry: false,
          timeout: Math.max(1000, timeoutMs - 1000) }),
        new Promise((_, reject) => { deadline = setTimeout(() => reject(Error('API request timeout')), timeoutMs); })
      ]);
      log('api-response', { requestMs: Date.now() - started });
      return result;
    } finally { clearTimeout(deadline); }
  }
  async function listTickets(token) {
    const started = Date.now(), found = new Map(), visited = new Set();
    const path = '/api/v2/views/' + encodeURIComponent(VIEW_ID) + '/tickets.json';
    let url = path + '?per_page=100', pages = 0;
    while (url) {
      if (!stillOwns(token)) throw Error('Leadership expired or changed');
      if (++pages > 25 || visited.has(url)) throw Error('Incomplete scan: pagination safety limit');
      visited.add(url);
      const remaining = 25000 - (Date.now() - started);
      if (remaining < 1000) throw Error('Complete scan exceeded time budget');
      const result = await request(url, Math.min(12000, remaining));
      if (!result || !Array.isArray(result.tickets)) throw Error('Invalid View tickets response');
      for (const ticket of result.tickets) {
        if (ticket.id == null || !Object.prototype.hasOwnProperty.call(ticket, 'assignee_id') || !ticket.status) {
          throw Error('Incomplete ticket data');
        }
        if (String(ticket.assignee_id) === agentId && ACTIVE.has(ticket.status)) found.set(String(ticket.id), ticket);
      }
      const next = result.next_page || (result.meta && result.meta.has_more && result.links && result.links.next);
      if (result.meta && result.meta.has_more && !next) throw Error('Missing pagination link');
      if (next) {
        const parsed = new URL(next, 'https://zendesk.invalid');
        if (parsed.pathname !== path && parsed.pathname !== path.replace('.json', '')) throw Error('Unexpected pagination path');
        url = parsed.pathname + parsed.search;
      } else url = null;
    }
    if (!stillOwns(token)) throw Error('Discarding stale scan after leadership change');
    return { tickets: [...found.values()], pages, requestCycleMs: Date.now() - started };
  }
  async function sound(ticketIds = [], token = null) {
    log('audio-attempt', { ticketIds });
    try {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context) throw Error('Web Audio API unavailable');
      if (!audio || audio.state === 'closed') {
        audio = new Context();
        audio.onstatechange = () => log('audio-state', { state: audio.state });
      }
      if (audio.state !== 'running') {
        let timeout;
        try {
          await Promise.race([audio.resume(), new Promise((_, reject) => {
            timeout = setTimeout(() => reject(Error('Audio resume blocked or timed out')), 1500);
          })]);
        } finally { clearTimeout(timeout); }
      }
      if (token !== null && !stillOwns(token)) throw Error('Audio canceled after leadership change');
      if (audio.state !== 'running') throw Error('AudioContext is ' + audio.state);
      const start = audio.currentTime + 0.02;
      [
        { frequency: 1760, at: 0, duration: 0.085 },
        { frequency: 1760, at: 0.13, duration: 0.085 },
        { frequency: 1320, at: 0.26, duration: 0.15 }
      ].forEach(note => {
        const oscillator = audio.createOscillator(), gain = audio.createGain();
        const at = start + note.at;
        oscillator.type = 'triangle'; oscillator.frequency.value = note.frequency;
        gain.gain.setValueAtTime(0, at);
        gain.gain.linearRampToValueAtTime(0.30, at + 0.004);
        gain.gain.setValueAtTime(0.30, at + 0.025);
        gain.gain.linearRampToValueAtTime(0, at + note.duration);
        oscillator.connect(gain); gain.connect(audio.destination);
        oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
        oscillator.start(at); oscillator.stop(at + note.duration + 0.01);
      });
      log('audio-play-started', { ticketIds, state: audio.state });
      return true;
    } catch (error) {
      log('audio-blocked-or-failed', { ticketIds, name: error.name, message: error.message }, 'warn');
      return false;
    }
  }
  async function commit(result, token) {
    return transaction(state => {
      if (!owns(state, token)) return { kind: 'stale' };
      const old = getJSON(cacheKey, []);
      if (Array.isArray(old)) for (const id of old) seen.add(String(id));
      const candidates = state.baselineReady ? result.tickets.filter(t =>
        !seen.has(String(t.id)) && CHANNELS.has(t.via && t.via.channel)) : [];
      for (const t of result.tickets) seen.add(String(t.id));
      putJSON(cacheKey, [...seen]);
      log(state.baselineReady ? 'poll-ok' : 'baseline-ready', {
        assignedCount: result.tickets.length, pages: result.pages, newCandidates: candidates.length,
        requestCycleMs: result.requestCycleMs });
      for (const t of candidates) log('assignment-candidate', { ticketId: String(t.id), channel: t.via.channel, status: t.status });
      if (candidates.length) state.pending.push({ id: TAB + ':' + Date.now(),
        ticketIds: candidates.map(t => String(t.id)), attempts: 0, nextTryAt: 0, expiresAt: Date.now() + 45000 });
      const activeIds = new Set(result.tickets.map(t => String(t.id)));
      for (const item of state.pending) item.ticketIds = item.ticketIds.filter(id => activeIds.has(id));
      state.pending = state.pending.filter(item => item.ticketIds.length && item.expiresAt > Date.now() && item.attempts < 2).slice(-20);
      state.baselineReady = true; state.failures = 0;
      state.notBefore = 0; state.stopped = null; state.lastSuccessAt = Date.now();
      state.leaseUntil = Date.now() + LEASE_MS;
      lastIds = new Set(result.tickets.map(t => String(t.id))); lastListAt = new Date().toISOString();
      return { kind: 'committed' };
    });
  }
  async function playPending(token) {
    const claim = await transaction(state => {
      if (!owns(state, token)) return { kind: 'stale' };
      state.pending = state.pending.filter(item => item.expiresAt > Date.now() && item.attempts < 2);
      const batch = state.pending.filter(item => item.nextTryAt <= Date.now());
      for (const item of batch) { item.attempts++; item.nextTryAt = Date.now() + INTERVAL; }
      return { kind: 'audio', ids: batch.map(item => item.id), ticketIds: [...new Set(batch.flatMap(item => item.ticketIds))] };
    });
    if (claim.kind !== 'audio' || !claim.ticketIds.length) return;
    const played = await sound(claim.ticketIds, token);
    await transaction(state => {
      if (!owns(state, token)) return { kind: 'stale' };
      if (played) state.pending = state.pending.filter(item => !claim.ids.includes(item.id));
      return { kind: 'audio-complete' };
    });
  }
  function schedule(delay) {
    clearTimeout(timer);
    if (exiting) return;
    const wait = Math.max(500, delay);
    dueAt = Date.now() + wait;
    timer = setTimeout(() => tick('timer'), wait);
  }
  async function tick(reason = 'timer') {
    if (!agentId || busy || exiting) return;
    busy = true; clearTimeout(timer);
    const started = Date.now();
    log('tick', { reason, timerLateMs: reason === 'timer' && dueAt !== null ? Math.max(0, started - dueAt) : null,
      gapMs: lastStart === null ? null : started - lastStart });
    lastStart = started;
    let nextDelay = INTERVAL;
    try {
      const claim = await transaction(state => {
        const now = Date.now();
        if (state.stopped) return { kind: 'stopped', status: state.stopped };
        if (state.owner !== TAB && state.leaseUntil > now) {
          return { kind: 'standby', wait: Math.min(INTERVAL, state.leaseUntil - now + 50) };
        }
        if (state.owner !== TAB) { state.owner = TAB; state.epoch++; log('leader-acquired', { epoch: state.epoch }); }
        state.leaseUntil = now + LEASE_MS;
        const until = Math.max(state.notBefore, state.nextPollAt);
        if (until > now) return { kind: 'wait', wait: Math.min(INTERVAL, until - now) };
        state.lastAttemptAt = now;
        return { kind: 'run', token: state.epoch };
      });
      if (claim.kind === 'standby' || claim.kind === 'wait') { nextDelay = claim.wait; return; }
      if (claim.kind !== 'run') { log('poll-skipped', { reason: claim.kind }); return; }
      fence = claim.token;
      log('poll-start', { epoch: fence });
      try {
        const result = await listTickets(fence);
        const committed = await commit(result, fence);
        if (committed.kind !== 'committed') { log('scan-not-committed', { reason: committed.kind }); return; }
        await playPending(fence);
        await transaction(state => {
          if (!owns(state, fence)) return { kind: 'stale' };
          state.nextPollAt = Date.now() + INTERVAL;
          state.leaseUntil = Date.now() + LEASE_MS;
          return { kind: 'scheduled' };
        });
        log('poll-finished', { cycleMs: Date.now() - started, nextInMs: INTERVAL });
      } catch (error) {
        const status = errorStatus(error), serverWait = retryAfter(error);
        const updated = await transaction(state => {
          if (!owns(state, fence)) return { kind: 'stale' };
          state.failures++;
          const transient = !status || status === 408 || status >= 500;
          const delay = status === 429 ? Math.max(serverWait, 60000) :
            Math.max(serverWait, transient ? Math.min(30000, 5000 * Math.pow(2, Math.min(state.failures - 1, 3))) : 60000);
          state.notBefore = Date.now() + delay;
          state.nextPollAt = state.notBefore;
          state.leaseUntil = Date.now() + LEASE_MS;
          if ([400, 401, 403, 404, 422].includes(status)) state.stopped = status;
          return { kind: 'error', delay, failures: state.failures, stopped: state.stopped };
        });
        log('poll-failed', { status, message: error.message || error.statusText || 'API request failed', ...updated }, 'warn');
        if (updated.kind === 'error') nextDelay = Math.min(INTERVAL, updated.delay);
      }
    } catch (error) {
      log('coordinator-error', { message: error.message }, 'error');
    } finally {
      busy = false; await saveLogs();
      if (deferredWake) { deferredWake = false; schedule(500); }
      else schedule(nextDelay);
    }
  }
  async function wake(reason) {
    log('wake', { reason });
    if (!agentId || exiting) return;
    if (busy) { deferredWake = true; return; }
    await transaction(state => {
      // Never bypass server cooldowns or hammer the API on repeated focus events.
      if (!state.stopped && Date.now() >= state.notBefore && Date.now() - state.lastAttemptAt >= 3000) state.nextPollAt = 0;
      return { kind: 'wake' };
    });
    return tick(reason);
  }
  document.addEventListener('visibilitychange', () => {
    log('frame-visibility-change');
    if (document.visibilityState === 'visible') wake('frame-visible');
  });
  document.addEventListener('resume', () => wake('resume'));
  window.addEventListener('online', () => wake('online'));
  window.addEventListener('focus', () => wake('frame-focus'));
  window.addEventListener('pageshow', () => { exiting = false; wake('pageshow'); });
  window.addEventListener('offline', () => log('offline'));
  window.addEventListener('pagehide', () => {
    exiting = true; clearTimeout(timer); log('pagehide'); saveLogs();
    // Best effort release. Frozen/discarded pages are handled by lease expiry instead.
    transaction(state => {
      if (state.owner === TAB) { state.owner = null; state.leaseUntil = 0; }
      return { kind: 'released' };
    }).catch(() => {});
  });
  window.EmailNotifier = {
    testSound: () => sound([]),
    pollNow: () => tick('manual'), // Respects shared due time and server cooldown.
    diagnostics: () => ({ version: VERSION, agentId, viewId: VIEW_ID, tab: TAB, busy, storageOK,
      strictCrossTabLock: !!(storageOK && navigator.locks && navigator.locks.request),
      coordination: stateSnapshot, cacheCount: seen.size, lastListAt, lastListCount: lastIds.size,
      intervalMs: INTERVAL, audioState: audio ? audio.state : 'not-created' }),
    exportLogs: () => ({ version: VERSION, agentId, viewId: VIEW_ID, tab: TAB,
      exportedAt: new Date().toISOString(), events: events.slice() }),
    restart: async () => {
      if (busy) throw Error('Wait for the current scan to finish');
      await transaction(state => {
        state.stopped = null; // Explicit admin action after fixing configuration/auth.
        return { kind: 'restart' };
      });
      return wake('manual-restart');
    }
  };
  (async () => {
    const current = await requestCurrentUser();
    agentId = String(current.id);
    cacheKey = 'email-notifier:poll-v1:agent:' + agentId;
    stateKey = 'email-notifier:coordinator-v4:agent:' + agentId + ':view:' + VIEW_ID;
    logKey = 'email-notifier:health-v4:agent:' + agentId;
    const history = getJSON(logKey, []);
    if (Array.isArray(history)) events = history.slice(-1500).concat(events).slice(-2000);
    const old = getJSON(cacheKey, []);
    if (Array.isArray(old)) seen = new Set(old.map(String));
    if (!(navigator.locks && navigator.locks.request)) log('no-web-locks: single-tab mode required', {}, 'warn');
    await transaction(state => {
      // Reload may retry a fixed configuration error, but not before its cooldown.
      state.stopped = null;
      return { kind: 'initialized' };
    });
    log('ready', { version: VERSION, agentId, mode: 'coordinated-view', viewId: VIEW_ID, intervalMs: INTERVAL });
    await tick('startup');
  })().catch(error => { log('initialization-failed', { message: error.message }, 'error'); saveLogs(); });
  async function requestCurrentUser() {
    let deadline;
    try {
      const result = await Promise.race([client.get('currentUser'), new Promise((_, reject) => {
        deadline = setTimeout(() => reject(Error('currentUser initialization timeout; reload Zendesk')), 15000);
      })]);
      if (!result.currentUser || !result.currentUser.id) throw Error('currentUser.id missing');
      return result.currentUser;
    } finally { clearTimeout(deadline); }
  }
})();
