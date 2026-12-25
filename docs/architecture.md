# Архитектура perco-monitor

Описание текущего состояния сервиса по завершённой спеке [backend-update-state-atomic-cache-and-ui-polish.md](specs/archive/backend-update-state-atomic-cache-and-ui-polish.md) (архивные итерации: [fix-event-direction-and-cache-stability.md](specs/archive/fix-event-direction-and-cache-stability.md), [statuses-cooldown-and-pass-events.md](specs/archive/statuses-cooldown-and-pass-events.md)). Файл — справочник по границам модулей, потокам данных и контрактам; детали изменений ищите в спеке.

## Что это

Express-5-сервис (CommonJS, Vanilla JS на фронте без сборки), который показывает табло общежитий `/moroz` и `/gorko`: список студентов по этажам и комнатам со статусом «в здании / ушёл / неизвестно». Источник данных — PERCo-Web (`https://perco.aviakat.ru`, API `3.0.1.111`). Данные забираются гибридно: push-события прохода от PERCo (`POST /api/event`) + фоновый опрос (`syncRoster` каждые 6 ч / `reconcileEvents` каждые 2 ч и при каждом старте с готовым кэшем); открытые страницы получают сигнал об обновлении по SSE с фолбэком на 5-минутный поллинг.

## Модули

| Слой | Файл | Ответственность |
|---|---|---|
| Точка входа | `src/index.js` | `express.json()`, `/static`, `/api`, страницы `/`, `listen(PORT)` |
| Конфиг | `src/config.js` | креды и `PERCO_TOKEN` из `.env`, `hostelMapping` (`moroz`/`gorko`), зоны (`ids: "3, 4"` — зоны общежитий для отчёта о проходах, `enter` — общежития, `exit` — улица/«Техникум», карта `readers` `'deviceId:resourceNumber' -> { from, to }` для `/api/event`), подразделение 5, имена доп. полей, `updateCooldownMs`, `rosterSyncMs`/`eventsSyncMs` (`ROSTER_SYNC_HOURS`/`EVENTS_SYNC_HOURS`, дефолты 6/2 ч; мусор/`<=0`/>596 ч → дефолт); бросает при отсутствии `PERCO_URL/LOGIN/PASSWORD` |
| Провайдер PERCo | `src/services/percoService.js` | синглтон `new PercoService()`: `init()` в конструкторе → чтение кэша; без кэша — `_runFullUpdate()` (ростер + отчёт о проходах под общим локом), с кэшем — пересчёт статусов только в памяти (без затирания `lastEvent`/сдвига `lastSuccessfulUpdate`) + фоновый `reconcileEvents()` на 14 дней, плановые таймеры 6 ч/2 ч (`_runScheduled` с коалесцированием); `_fetch` (`401` → `_refreshTokenSingleFlight` + один повтор; `AbortSignal.timeout`: 30 с по умолчанию, 60 с для `/api/accessReports/events`), `_getNewToken` (валидация строки токена до записи), `_getAllStudentsInfo` (карточки пачками по 256; после первой пачки с ошибкой цикл обрывается до merge), `_processLastEvents(daysToFetch)` (пагинация по `page`, `rooms: "3, 4"`, поле `event.id` — порядковый номер строки на странице (`1..rows`), дедуп только по составному ключу `user_id|time_label|zone_exit_id|zone_enter_id`, лимит `MAX_EVENT_PAGES = 50`), `_lookupLastPassesForUnknown` (точечный запрос `/api/accessReports/events` с фильтром `userIds=<id>`, `rows: 1`, `sidx: time_label`, `sord: desc` с `2024-01-01` до сегодня: с `rooms: "3, 4"` заполняет `lastEvent`, без `rooms` — справочный `lastAnyEvent`, статус остаётся `unknown`), `activeUpdateKind` (скрывает `'push'`), `_runLocked(kind, label, fn)` и `_withLock` (`finally`: сброс лока → `broadcastUpdate()` для `'full'|'events'|'roster'` → `_flushCoalesced()`), `_lastReconcileAt` (окно плановой сверки `4..14` дней при сохранении порога 14 дней), `startManualUpdate` (`409` без оценки секунд, `429` с `retryAfterSec`), `_syncRosterWork`/`_reconcileEventsWork` (отчёт авторитетен при равном времени), `_queueWrite` (общая очередь записи кэша), `applyExternalEvent` (карта `zones.readers`, откат ссылки при `written === false` до `_releaseLock()`), `addSseClient`/`broadcastUpdate` (реестр SSE `Map<res, cleanup>` с остановкой heartbeat), `getStudents` (синхронный, всегда из памяти) |
| Кэш | `src/services/dbService.js` | `students.db.json`: `read()` (Map по числовому id), `write()` (атомарная запись: `students.db.json.tmp` → `fs.rename` с до 3 повторов при `EPERM`/`EBUSY` и `unlink` `.tmp` при ошибке), `getStat()` |
| HTTP API | `src/controllers/apiController.js`, `src/routes/apiRoutes.js` | `GET /api/students?hostel=<slug>` (`meta: { lastUpdate, hostel, isUpdating, updateKind, counts }`), `POST /api/students/update` (`startManualUpdate` → `202`/`409`/`429`, чистые сообщения без эмодзи, `409` без `Retry-After`/`retryAfterSec`), `POST /api/event` (маршрутный парсер `express.text({ type: 'application/x-www-form-urlencoded' })`; `handleEvent`: быстрый `200`, ошибка парсинга — `400`; `applyExternalEvent` фоном), `GET /api/events/stream` (SSE: `addSseClient`, сигнал `event: update`, без данных студентов) |
| Страницы | `src/routes/pagesRoutes.js` | `GET /:hostel` → `views/monitor.html` с инъекцией `window.APP_CONFIG = { statuses }`; неизвестный слаг (вкл. `/obch1`, `/obch2`, `/Moroz`) → редирект на `/`; `GET /` → `views/index.html` |
| Правила | `src/utils/helpers.js` | `FUTURE_TOLERANCE_MS`, `formatDate`, `extractStudentHostelFields`, `parseEventTime`, `isNewerEvent` (строгое сравнение времён событий PERCo с NaN-безопасностью), `isFreshEvent` (с защитой от будущего сверх допуска)/`isDormEvent`/`determineFreshStudentStatus`, `structureStudentsByFloorAndRooms` (этаж = первый символ комнаты), `updateEnvToken` (перезапись `.env`), `dir` |
| Клиент | `static/js/studentsRender.js`, `static/styles/style.css`, `static/vendor/aviakat-style/` | UI на **aviakat-style 2.0.8** (вендорирован в `static/vendor/aviakat-style/` без сборки и CDN; утилиты `.avi-scroll`, `.avi-text-base`, `.avi-m-0`, `.avi-gap-3`, `.avi-truncate`, `.avi-tabular-nums`, `.avi-spin` и живые tooltip; в 2.0.8 исправлена специфичность `:where(:is(...))` у отступов, поэтому локальный `.monitor-header .last-update { margin: 0 }` не нужен); слаг из `location.pathname`, `GET /api/students` (счётчики и статус обновления берутся из `meta.*`, уведомление `cooldown` не затирается push-событиями; гонка ответов отсекается монотонным `fetchSeq`, ошибка при уже загруженном списке не очищает список), кнопка «Обновить» (`POST /api/students/update` → `202`/`409`/`429`, без эмодзи в `.last-update`/`.empty-state`; при `409` без двойного `renderMonitor()`), переключатель вида `list`/`columns` с сохранением в `localStorage.viewMode` (в колоночном режиме комнаты не разрываются) и отдельный переключатель формата ФИО `full`/`short` с сохранением в `localStorage.nameMode` (`Полное ФИО` / `Неполное ФИО`, полное ФИО всегда сохраняется в тултипах); кнопки `.view-mode` и `.name-mode` объединены в `.btn-group` (`role="group"`, временное локальное правило до обновления вендора с `.avi-btn-group`), нейтральный тултип `unknown` (с `lastAnyEvent`, если он новее `lastEvent`, NaN-безопасно; полное ФИО первой строкой во всех ветках, без эмодзи; даты событий отображаются как `DD.MM.YYYY HH:MM:SS`, API/кэш и `parseTime` используют исходный формат), тултип бейджа «Неизвестно» — построчный список `<комната> — <ФИО>` до 15 строк + `…и ещё N` через `data-tooltip` (без `innerHTML`); бейдж «Всего» показывает до 10 последних `lastEvent` по загруженным студентам, отсортированных от нового к старому; каждая запись — две строки `<комната> — <ФИО>` и `<дата> (<откуда> → <куда>)` (без правок бэкенда), `EventSource('/api/events/stream')` → `fetchData()` по сигналу `update` (`close` на `beforeunload`); 5-мин поллинг и 12-часовая перезагрузка — фолбэк; `.avi-tooltip-pop` в `style.css`: `white-space: pre-line`, `font-variant-numeric: tabular-nums`, `width: max-content`, `max-width: min(24rem, calc(100vw - 1rem))` (тултип строки — многострочный: 1-я строка ФИО, далее статус/проход; бейдж — построчный список номеров, длинное ФИО может переноситься, ≤24rem) |

## Поток данных (текущий)

`init()` → `dbService.read()` → если кэш пуст: `_runFullUpdate()` под общим локом (`daysToFetch = 14`); если история есть: `lastSuccessfulUpdate = fileStat.mtime`, `_normalizeStatuses()` (только пересчёт `currentStatus` в памяти, без затирания `lastEvent`, записи на диск и SSE) + фоновый `reconcileEvents()` (`daysToFetch = 14`, т.к. `_lastReconcileAt === null`). Сам `_runFullUpdate()`: `_syncRosterWork()` (`GET /api/users/staff/fullList?division=5&status=active`, затем карточки `GET /api/users/staff/:id` пачками по 256; `401` обрабатывает `_fetch` — single-flight `POST /api/system/auth` + один повтор; `_getNewToken()` проверяет непустую строку `token`; студентов без полей `Общежитие` и `№ комнаты` пропускаем; ошибка любой карточки прерывает цикл до merge и сохранения — ростер не усекается) → `_reconcileEventsWork(lastEventRefs, daysToFetch)` (`GET /api/accessReports/events` за `daysToFetch` дней, `rooms: "3, 4"` — только турникеты общежитий, `rows: 5000`, пагинация по `page`: окно `dateBegin/dateEnd` заморожено на все страницы, ориентир окончания — `records` по уникальным составным ключам (`user_id|time_label|zone_exit_id|zone_enter_id`, т.к. `event.id` в отчёте — порядковый номер строки на странице `1..rows`, не глобальный ID) / пустая страница / `MAX_EVENT_PAGES = 50`; при равном `time_label` отчёт PERCo авторитетен и исправляет направление/статус) → статус `online`/`offline` только по проходам общежитий (`zones.enter` — `Общежитие №1/№2`, не старше 14 дней); для студентов вне выборки (если не затронуты push во время цикла) при `daysToFetch < 14` пересчёт по 14-дневному порогу, при полном окне — явный `unknown`; для `unknown` в конце сверки до записи вызывается `_lookupLastPassesForUnknown()` (точечно по `userIds`, до 4 параллельно; ошибка одного пользователя не роняет цикл; push во время запроса пропускается; повторно не запрашивается, если `lastAnyEvent` уже заполнен) → `_queueWrite()` (при `written === true` обновляются `_lastReconcileAt = Date.now()` и `lastSuccessfulUpdate = new Date()`) → в `finally` у `_withLock()`: сброс `_activeLockKind`/`isUpdating` → `broadcastUpdate()` → `_flushCoalesced()`. Планово: `syncRoster` каждые 6 ч (только память, без записи файла), `reconcileEvents` каждые 2 ч (после успешной сверки в процессе — дельта `4..14` дней от `_lastReconcileAt`, с записью); при занятом локе тик коалесцируется (один отложенный запуск после освобождения).

Браузер читает `GET /api/students` — сразу по SSE-сигналу `update` (поток `/api/events/stream`), фолбэк — раз в 5 минут: ответ `{ meta: { lastUpdate, hostel, isUpdating, updateKind, counts: { total, online, offline, unknown } }, data: { [этаж]: { [комната]: [студент] } } }`, поля студента: `id`, `name`, `hostel`, `hostelRoom`, `currentStatus` (`online|offline|unknown`), `lastEvent` (`{ time, from, to } | null`; у старого кэша до первого цикла может быть `undefined`), `lastAnyEvent` (`{ time, from, to } | null` — последний проход в целом для `unknown`, например через Техникум, если он новее `lastEvent`).

## Push-события прохода (Фаза 2–3)

В PERCo-Web «Реакции на события» с действием «Выполнить http-запрос» (`type_id: 114`) шлют `POST` на указанный URL при каждом событии считывателя. Одна реакция с несколькими условиями типа `2` (устройство + считыватель) работает по логике **«ИЛИ»** — подтверждено живым тестом 2026-12-24 на `dev7`/`dev13`/`dev18` (все 6 считывателей срабатывали из одной реакции `17`).

**Боевая реакция в PERCo:** одна общая `id=17` (`PercoMon`, `is_on=1`) → `POST http://192.168.15.50:3005/api/event`, условия: `dev9` (`192.168.9.95`, r1/r2) и `dev11` (`192.168.9.96`, r1/r2). Старые 4 реакции (`4–7`: `PercoMonitorMorozOut`/`MorozIn`/`GorkoIn`/`GorkoOut`) удалены 2026-12-24; реакция `16` (`MAX`) не относится к проекту.

**Формат HTTP-запроса от PERCo (подтверждён на `3.0.1.111`):**

- метод: `POST`, заголовки: `accept`, `content-type`, `user-agent`, `content-length`, `accept-encoding`, `host`, `connection`;
- `Content-Type: application/x-www-form-urlencoded`, но тело — **сырой JSON-объект** (не `key=value`; парсер должен быть `express.text({ type: 'application/x-www-form-urlencoded' })` + `JSON.parse`, а не `express.urlencoded`);
- пример формы payload (значения обезличены; реальные ФИО/карты не приходят/не логируются):

```json
{
  "id": 6233669,
  "time_label": "2026-12-24 18:31:50",
  "event_type": 17,
  "device_id": 7,
  "user_id": 0,
  "operator_id": null,
  "resource_number": 1,
  "identifier": "<string>",
  "access_zone_id1": 2,
  "access_zone_id2": 1,
  "segment_id": null,
  "description": null,
  "event_resource_type_id": 1,
  "event_subcategory_id": 1,
  "isProcessing": true
}
```

- типы `event_type`, прилетающие с того же URL:
  - `17` — «Проход по идентификатору» (обрабатываем только его; `event_resource_type_id: 1`, `event_subcategory_id: 1`, `operator_id: null`);
  - `131072` — индикация/дубль прохода (замечена на `r1`, `operator_id: number`, `event_subcategory_id: 11`);
  - `31` — ИУ не закрыто (`event_subcategory_id: 1`);
  - `5107`/`5108` — ИУ разблокировано/заблокировано (`resource_number: 1`, `user_id`/`identifier`/`access_zone_id1`/`access_zone_id2`: `null`, `event_resource_type_id: 13`, `event_subcategory_id: 5`);
- **критический нюанс (ловушка направления):** `access_zone_id1` и `access_zone_id2` в webhook-реакции **НЕ** отражают фактическое направление прохода — они всегда передают статическую пару настроек контроллера `(in_id, out_id)` из `/api/devices/:id`. Подтверждено 2026-12-24 сверкой 6 живых проходов на `dev7`/`dev13`/`dev18` против `/api/accessReports/events`:
  - `resource_number === 1` (`r1`): направление **`out_id → in_id`**;
  - `resource_number === 2` (`r2`): направление **`in_id → out_id`**;
  - контроллеры общежитий (из `/api/devices/:id`): `dev9` (`192.168.9.95`, Общежитие №1) имеет `in_id=1`, `out_id=3` → `r1` = выход (`3 → 1`), `r2` = вход (`1 → 3`); `dev11` (`192.168.9.96`, Общежитие №2) имеет `in_id=4`, `out_id=1` → `r1` = вход (`1 → 4`), `r2` = выход (`4 → 1`).
  - *Реализация:* обработчик `/api/event` читает направление строго из `config.properties.zones.readers` (`'9:1'`, `'9:2'`, `'11:1'`, `'11:2'`).
- **нюанс API редактирования реакций PERCo (`3.0.1.111`):**
  - чтение: `GET /api/eventAction/list`, `GET /api/eventAction/:id`;
  - создание: `PUT /api/eventAction`;
  - обновление: **`POST /api/eventAction/:id`** (`PUT /api/eventAction/:id` возвращает `404`), из объектов `conditions[]` и `actions[]` нужно убрать `id`/`action_id`, а у `actions[]` с `type_id: 114` не передавать `object_id: null` (иначе `400`: «ожидается number»);
  - удаление: `DELETE /api/eventAction/:id`.
- `user_id` — ключ `studentsData` (Map по числовому id), имя/комнату/общежитие даёт кэш ростера;
- сеть: PERCo-Web (`192.168.9.3`) ходит на `192.168.15.50`; на машине с сервером нужен открытый TCP-порт и отсутствие блокирующего правила для `node.exe` в брандмауэре Windows (по умолчанию стояло «Node.js JavaScript Runtime — Запретить»).
- диагностический приёмник: `tools/perco-test-server.js` (восстановлен, слушает только `POST /api/test` на `:8777`, остальное — `404`, логирует только безопасные поля в `.perco-test-webhook.log`, без ФИО/карт/чужих `user_id`).

Обработчик `/api/event`: быстрый `200` до тяжёлых операций; маршрутный middleware `express.text({ type: 'application/x-www-form-urlencoded' })`, `JSON.parse(req.body)` (ошибка парсинга — `400`); фильтр `event_type === 17`; валидация **до** мутации (`user_id` в кэше, `parseEventTime` и `<= now + FUTURE_TOLERANCE_MS`, поиск пары `${deviceId}:${resourceNumber}` в `zones.readers` — неизвестная пара логируется без ПДн и отбрасывается, `isDormEvent`, не старше/равно сохранённому `lastEvent`, дедуп по `payload.id` в `_seenEventIds`); запись через `_queueWrite()`, `_seenEventIds.add` и SSE-сигнал `broadcastUpdate()` только после `written === true`; при `written === false` — откат ссылки `student.lastEvent === appliedEvent` до `_releaseLock()`.

## Гибридная схема

- `syncRoster()` (`ROSTER_SYNC_HOURS`, 6 ч) — состав и комнаты; не сбрасывает статусы выживших, новичкам `unknown`, файл пишется только в полном цикле с `reconcileEvents()`; плановый тик без reconcile копит изменения в памяти.
- `reconcileEvents()` (`EVENTS_SYNC_HOURS`, 2 ч и фоном при каждом старте с готовым кэшем) — события с пагинацией (`rooms: "3, 4"`, `rows: 5000`; ориентир — `records` по уникальным составным ключам `${user_id}|${time_label}|${zone_exit_id ?? zone_exit}|${zone_enter_id ?? zone_enter}` / пустая страница / `MAX_EVENT_PAGES = 50`; окно `dateBegin/dateEnd` заморожено на все страницы; при равном `time_label` отчёт авторитетен), при старте и ручном полном цикле запрашивает `14` дней, а на плановых тиках после успешного цикла в процессе — дельту `4..14` дней от `_lastReconcileAt`; статус `online`/`offline` только по общежитским проходам не старше 14 дней, остальным при коротком окне пересчёт по `lastEvent`, при полном — `unknown`.
- Общая очередь записей в `percoService` (`_queueWrite()`) — вызовы `dbService.write()` сериализованы (атомарный `tmp` → `fs.rename` с до 3 повторов при `EPERM`/`EBUSY`), формат JSON не меняется; `_runLocked(kind, label, fn)` оборачивает `syncRoster()`/`reconcileEvents()`, `_withLock(fn, kind)` отслеживает `'full' | 'events' | 'roster'` (`'push'` скрывается геттером `activeUpdateKind`); в `finally` сначала сбрасываются `_activeLockKind`/`isUpdating`, затем уходит `broadcastUpdate()` (для `'full' | 'events' | 'roster'`), и только потом `_flushCoalesced()`.
- Токен: single-flight перевыпуск одним промисом, повтор одного запроса в `_fetch` (кроме `/api/system/auth`), auth-ошибки из пачечного `catch` пробрасываются наверх; `_getNewToken()` проверяет непустую строку перед записью. Каждый запрос `_fetch` ограничен `AbortSignal.timeout` (30 с; 60 с для страницы отчёта `/api/accessReports/events`).
- Очередь задач taskmd: `.taskmd.yaml` в плоской форме (`dir: ./docs/tasks`), завершённые задачи итерации перенесены в `docs/tasks/archive/`.
- Клиент: SSE под `/api`, чистка по `close`, heartbeat, reconnect; 5-минутный поллинг — фолбэк.

## Ключевые ограничения и инварианты

- Страницы `/moroz`, `/gorko` и `GET /api/students` без логина/пароля — локальная сеть; кнопка «Обновить» без ключей.
- `PERCO_TOKEN` только на бэкенде, в `window.APP_CONFIG` не попадает.
- Каждый студент в бэкенде имеет `currentStatus` строго из `'online' | 'offline' | 'unknown'`; `meta.counts.online + meta.counts.offline + meta.counts.unknown === meta.counts.total`. `state.notice` снимается при новом `lastUpdate`, а `noticeKind === 'started' | 'busy'` — когда `meta.isUpdating === false` (уведомление `'cooldown'` не затирается push-событиями).
- Ручной `POST /api/students/update`: `202` (старт — обновление придёт по SSE), `409` (уже идёт, приоритет над `429`, в том числе во время `'push'`; `{ message }` без `Retry-After` и `retryAfterSec`), `429` (`Retry-After`, `retryAfterSec`); пауза `UPDATE_COOLDOWN_MINUTES` (30 мин) только на ручной вызов, фоновый интервал не блокируется. При `409`/`429` клиент сбрасывает `state.error`, показывает `state.notice` и не чистит список. Все JSON-ответы `apiController.js`, `.last-update` и `.empty-state` — без эмодзи.
- Статус `online`/`offline` определяется только проходами через турникеты общежитий (`zones.enter`) за 14 дней; проход через Техникум статус не меняет и в `lastEvent` не сохраняется. `init()` без кэша (`students.db.json` отсутствует/пуст) запускает полный `_runFullUpdate()`; при существующем кэше сразу отдаёт его (с `mtime`), пересчитывает `currentStatus` в памяти и фоном запускает `reconcileEvents()` на 14 дней.
- Секреты `.env`, ФИО, комнаты и выгрузки событий не попадают в Git, спеку и постоянные логи; `*.db.json`, `*.db.json.tmp` и `.perco-test-webhook.log` в `.gitignore`.
- Тестов, линтера и CI нет; `npm run check` — пофайловый `node --check`. Не импортировать `percoService` для пассивных проверок: он сразу идёт в боевой PERCo и пишет `.env`/`students.db.json`.

## Вне объёма / в планах

- **Планируемый 4-й статус `home` (`aviakat-obsh-bot`):** домик (дома / у родственников), обновление через будущий вебхук от бота `aviakat-obsh-bot`. В текущей итерации только зафиксировано в документации; контракт вебхука, расширение `statuses`, `STATUS_META`, `meta.counts` и приоритет над проходами PERCo будут спроектированы отдельно.
- **Отложено:** авторизация страниц и API, скрытие `stack` в ошибках, лимит тела `express.json`, `x-powered-by`, заголовки безопасности, `HOST`; отказ от перезаписи `.env` (`updateEnvToken`); проверка webhook `user:staff:*`; ограничение размера `_seenEventIds`; бессрочные SDK-ключи `sk_****`.
