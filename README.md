# Оновлення 0.3.0: Views API

Повністю замініть `assets/app.js` файлом `app.js` з цієї папки. У своєму `manifest.json` поставте `"version": "0.3.0"`. Решту файлів і логотипи збережіть. Перепакуйте попередньою командою, яка використовує `/` у ZIP paths, і оновіть поточний private app у Zendesk. Новий ZIP тут не створюється.

## Як працює

- `SOURCE = 'view'`, `VIEW_ID = '6971343069460'` — ваш Your unsolved tickets.
- Читається `/api/v2/views/6971343069460/tickets.json`; Search не використовується в цьому режимі.
- Повні сторінки View обробляються до звуку; offset/cursor pagination підтримуються. Незавершений або помилковий scan не змінює cache.
- Додатково перевіряються currentUser.id, ticket.assignee_id, активний status і канали email/mail/closed_ticket. View має включати всі потрібні тікети; інші його умови можуть приховати призначення.
- При кожному запуску перший успішний scan — тихий baseline. Нові для cache активні призначення після baseline — кандидати; один різкий тритоновий сигнал на batch.
- Cache збережений у тому самому ключі, що у 0.2.x, окремо за агентом в origin app. Побачений ticket ID більше не звучить, навіть після reassignment/reopen. Новопризначений старий тікет, якого cache не бачив, може звучати. Omnichannel/manual assignment не розрізняються.
- Споживання кандидата записується до playback; blocked sound автоматично не повторюється.
- 15 секунд паузи після scan; повторні/паралельні запуски однієї вкладки виключені. Web Locks захищає одночасні scans між вкладками цього origin. Для замірів використовуйте одну вкладку: окремі вкладки можуть почергово робити додаткові запити, а нова вкладка завжди має свій тихий baseline.
- Помилки отримують backoff; 429 враховує доступний Retry-After; 401/403/404 зупиняють polling до reload після виправлення доступу/View ID. Кожен API request має timeout, весь scan перевіряє 60-секундний budget і pagination guard.
- Сигнал генерується через Web Audio API, без WAV/MP3; backend/extension/token не потрібні. Autoplay лишається залежним від браузера.

## Чи однаковий View для всіх?

6971343069460 — ID View у вашому акаунті, а не agent ID. Якщо View спільний і має Assignee = current user, різні агенти використовують один ID та бачать власні тікети. Якщо View personal або обмежений ролями/групами, інший агент може не мати доступу. В іншому Zendesk account ID може відрізнятися. Код має додаткову перевірку assignee, але вона не може компенсувати відсутні у View тікети.

При запуску `view-info` показує title та conditions, щоб перевірити цю умову. Помилка metadata не блокує тест ticket endpoint. Я не перевіряв авторизовано налаштування цього View у вашому акаунті.

## Тест

1. Закрийте інші вкладки Zendesk та reload залишену.
2. Очікуйте `ready` з 0.3.0 / active-assigned-view, `view-info`, потім `baseline-ready`.
3. Тільки після baseline зробіть нове призначення. Запишіть час стандартного повідомлення Zendesk або assignment із ticket history.
4. Надішліть лог від попереднього poll до assignment-candidate/audio-play-started. `at` — UTC ISO timestamp, `requestMs` — запит, `cycleMs` — scan, `nextInMs` — наступна пауза. `updated_at` не використовується як час assignment: власний save також змінює його.
5. Сам звук: у execution context app iframe виконайте `EmailNotifier.testSound()`; стан: `EmailNotifier.diagnostics()`; ручна перевірка: `EmailNotifier.pollNow()` (не виконуйте багато разів, особливо після 429).

## Межі швидкості

Views API — наступний експеримент, не гарантований realtime. Документація попереджає, що система виконання Views призначена для періодичного використання та може кешувати часто запитувані Views. Згадана в Execute View межа 5/min стосується `/execute`, цей код використовує `/tickets`, але account/app limits та фактичні 429 однаково застосовні. Не ставте 5 секунд до перевірки поведінки.

Щоб повернути Search для порівняння, змініть лише `const SOURCE = 'view';` на `const SOURCE = 'search';`, перепакуйте й оновіть. Після перемикання перший scan знову тихий. Search має обмеження 1000 результатів і можливу затримку індексації. Не запускайте дві версії одночасно.

Браузер може сповільнити таймери в неактивних/приспаних вкладках. Призначення, яке виникло й зникло між scans, не виявляється. При reload/offline нові тікети, вже наявні на baseline, не звучать. За відсутності localStorage cache лише в пам'яті; після очищення cache можливі повторні кандидати.

Перевірено локально: syntax; View/Search modes; metadata; baseline; pagination; filters; partial failure; duplicates; audio denial; reload cache; timings; Retry-After; 404. Живу швидкість View, доступ інших агентів і browser autoplay потрібно перевірити у Zendesk.

Офіційні джерела:
- https://developer.zendesk.com/api-reference/ticketing/business-rules/views/
- https://support.zendesk.com/hc/en-us/articles/4408888828570-Creating-views-to-build-customized-lists-of-tickets
- https://developer.zendesk.com/api-reference/introduction/rate-limits/
