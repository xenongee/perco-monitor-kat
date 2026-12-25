# Архитектура perco-monitor

Описание текущего состояния сервиса и гибридной схемы Фаз 3 спеки [statuses-cooldown-and-pass-events.md](specs/statuses-cooldown-and-pass-events.md) (реализована в волне 2). Файл — справочник по границам модулей, потокам данных и контрактам; детали изменений ищите в спеке.

## Что это

Express-5-сервис (CommonJS, Vanilla JS на фронте без сборки), который показывает табло общежитий `/obch1` и `/obch2`: список студентов по этажам и комнатам со статусом «в здании / ушёл / неизвестно». Источник данных — PERCo-Web (`https://perco.aviakat.ru`, API `3.0.1.111`). Данные забираются гибридно (волна 2): push-события прохода от PERCo (`POST /api/event`) + редкий фоновый опрос (`syncRoster` каждые 6 ч / `reconcileEvents` каждые 2 ч); открытые страницы получают сигнал об обновлении по SSE с фолбэком на 5-минутный поллинг.

## Модули

| Слой | Файл | Ответственность |
|---|---|---|
| Точка входа | `src/index.js` | `express.json()`, `/static`, `/api`, страницы `/`, `listen(PORT)` |
| Конфиг | `src/config.js` | креды и `PERCO_TOKEN` из `.env`, `hostelMapping` (`obch1`/`obch2`), зоны (`ids: "1, 2"`, `enter`/`exit`, карта `byId` 1..4; «Техникум» = `exit`/offline), подразделение 5, имена доп. полей, `updateCooldownMs`, `rosterSyncMs`/`eventsSyncMs` (`ROSTER_SYNC_HOURS`/`EVENTS_SYNC_HOURS`, дефолты 6/2 ч; мусор/`<=0`/>596 ч → дефолт); бросает при отсутствии `PERCO_URL/LOGIN/PASSWORD` |
| Провайдер PERCo | `src/services/percoService.js` | синглтон `new PercoService()`: `init()` в конструкторе → чтение кэша, `_runFullUpdate()` (ростер + сверка последовательно под общим локом), коalesce-таймеры 6 ч/2 ч; `_fetch` (`401` → `_refreshTokenSingleFlight` + один повтор), `_getNewToken`, `_getAllStudentsInfo`, `_processLastEvents` (пагинация по `page`), `startManualUpdate`, `_syncRosterWork`/`_reconcileEventsWork`, `_queueWrite` (общая очередь записи кэша), `applyExternalEvent` (обработчик `/api/event`), `addSseClient`/`broadcastUpdate` (реестр SSE), `getStudents`, `getLastUpdateTime` |
| Кэш | `src/services/dbService.js` | `students.db.json`: `read()` (Map по числовому id), `write()` (сейчас два `writeFile`: `{}` → дамп), `getStat()` |
| HTTP API | `src/controllers/apiController.js`, `src/routes/apiRoutes.js` | `GET /api/students?hostel=<slug>`, `POST /api/students/update` (`startManualUpdate` → `202`/`409`/`429`), `POST /api/event` (маршрутный парсер `express.text({ type: 'application/x-www-form-urlencoded' })`; `handleEvent`: быстрый `200`, ошибка парсинга — `400`; `applyExternalEvent` фоном), `GET /api/events/stream` (SSE: `addSseClient`, сигнал `event: update`, без данных студентов) |
| Страницы | `src/routes/pagesRoutes.js` | `GET /:hostel` → `views/monitor.html` с инъекцией `window.APP_CONFIG = { statuses }`; неизвестный слаг → редирект на `/`; `GET /` → `views/index.html` |
| Правила | `src/utils/helpers.js` | `formatDate`, `extractStudentHostelFields`, `determineStudentStatus` (по `lastEvent.to`), `structureStudentsByFloorAndRooms` (этаж = первый символ комнаты), `updateEnvToken` (перезапись `.env`), `dir` |
| Клиент | `static/js/studentsRender.js` | слаг из `location.pathname`, `GET /api/students`, кнопка «Обновить» (`POST /api/students/update`), счётчики `online/offline/unknown`, `state.notice` для `409`/`429`; `EventSource('/api/events/stream')` → `fetchData()` по сигналу `update` (`close` на `beforeunload`); 5-мин поллинг и 12-часовая перезагрузка — фолбэк |

## Поток данных (текущий)

`init()` → `dbService.read()` → `_runFullUpdate()` под общим локом: `_checkServerStateAndToken()` (`GET /api/sysserver/getServerState`; `401` обрабатывает `_fetch` — single-flight `POST /api/system/auth` + один повтор) → `_syncRosterWork()` (`GET /api/users/staff/fullList?division=5&status=active`, затем карточки `GET /api/users/staff/:id` пачками по 256; студентов без полей `Общежитие` и `№ комнаты` пропускаем; ошибка любой карточки прерывает цикл до merge и сохранения — ростер не усекается) → `_reconcileEventsWork()` (`GET /api/accessReports/events` за 14 дней, `rooms: "1, 2"`, пагинация по `page`: окно `dateBegin/dateEnd` заморожено на все страницы, ориентир окончания — `records`/пустая страница, `total` — не общее число; последнее событие на `user_id`, самое свежее побеждает при любом порядке страниц) → статус по `zone_enter` (`Общежитие №1/№2` → `online`, `Неконтролируемая территория`/`Техникум` → `offline`, иначе `unknown`; без события — `unknown`, но свежий push-статус, применённый во время цикла, не гасится) → `_queueWrite()` → `broadcastUpdate()` → `lastSuccessfulUpdate`. Планово: `syncRoster` каждые 6 ч (только память, без записи файла), `reconcileEvents` каждые 2 ч (с записью); при занятом локе тик коалесцируется (один отложенный запуск после освобождения).

Браузер читает `GET /api/students` — сразу по SSE-сигналу `update` (поток `/api/events/stream`), фолбэк — раз в 5 минут: ответ `{ meta: { lastUpdate, hostel }, data: { [этаж]: { [комната]: [студент] } } }`, поля студента: `id`, `name`, `hostel`, `hostelRoom`, `currentStatus` (`online|offline|unknown`), `lastEvent` (`{ time, from, to } | null`; у старого кэша до первого цикла может быть `undefined`).

## Push-события прохода (Фаза 2–3)

В PERCo-Web «Реакции на события» с действием «Выполнить http-запрос» (`type_id: 114`) шлют `POST` на наш URL при каждом событии считывателя. Подтверждено живым тестом:

- тело: `Content-Type: application/x-www-form-urlencoded`, внутри — сырой JSON: `id`, `time_label` (`YYYY-MM-DD HH:MM:SS`, локальное), `event_type`, `device_id`, `user_id`, `operator_id`, `resource_number`, `identifier`, `access_zone_id1`, `access_zone_id2`, `event_resource_type_id`, `event_subcategory_id`, `isProcessing`;
- обрабатывать только `event_type === 17` («Проход по идентификатору»); `131072` (индикация), `5107`/`5108` (ИУ), `31` (ИУ не закрыто) — отбрасывать;
- зона назначения — `access_zone_id2` (1 Неконтролируемая, 2 Техникум, 3 Общежитие №1, 4 Общежитие №2), а не номер считывателя: `resource_number` 1/2 не означает вход/выход;
- `user_id` — ключ `studentsData` (Map по числовому id), имя/комнату/общежитие даёт кэш ростера;
- устройства: 9 (`192.168.9.95`, Общежитие №1), 11 (`192.168.9.96`, Общежитие №2), 13 (`192.168.9.98`, Техникум); считыватели 1 и 2 у каждого;
- сеть: PERCo-Web (`192.168.9.3`) ходит на `192.168.15.50`; на машине с сервером нужен открытый TCP-порт и отсутствие блокирующего правила для `node.exe` в брандмауэре Windows (по умолчанию стояло «Node.js JavaScript Runtime — Запретить»).

Обработчик `/api/event` (реализован в волне 1, Фаза 3): быстрый `200` до тяжёлых операций; маршрутный middleware `express.text({ type: 'application/x-www-form-urlencoded' })`, `JSON.parse(req.body)` (ошибка парсинга — `400`); фильтр `event_type === 17`; валидация (`user_id` в кэше, время парсится, не позже `now + допуск` (5 мин), `access_zone_id2` по `zones.byId`, не старше сохранённого `lastEvent`); дедупликация по `id` (множество в памяти); обновление статуса по `access_zone_id2`; запись через общую очередь сервиса (`_queueWrite()`); SSE-сигнал `broadcastUpdate()` после записи — волна 2.

## Гибридная схема (Фаза 3, реализована в волне 2)

- `syncRoster()` (`ROSTER_SYNC_HOURS`, 6 ч) — состав и комнаты; не сбрасывает статусы выживших, новичкам `unknown`, файл пишется только в полном цикле с `reconcileEvents()`; плановый тик без reconcile копит изменения в памяти.
- `reconcileEvents()` (`EVENTS_SYNC_HOURS`, 2 ч) — события с пагинацией (ориентир — `records`/пустая страница; `total` — не общее число записей; окно `dateBegin/dateEnd` заморожено на все страницы), всем статус по последнему событию, остальным `unknown`.
- Общая очередь записей в `percoService` (`_queueWrite()`) — реализована в волне 1: вызовы `dbService.write()` сериализованы, формат `write()` не меняется; обработчик `/api/event` берёт лок занятости (`isUpdating`) только если он свободен (не ломая лок фона), а пакетное применение сверяет свежесть `lastEvent`. Один общий лок на `syncRoster`/`reconcileEvents`/обработчик и coalesce периодических триггеров (отложенный запуск после освобождения лока, не пропуск) — волна 2.
- Токен: single-flight перевыпуск одним промисом, повтор одного запроса в `_fetch` (кроме `/api/system/auth`), auth-ошибки из пачечного `catch` пробрасываются наверх.
- Клиент: SSE под `/api`, чистка по `close`, heartbeat, reconnect; 5-минутный поллинг — фолбэк.

## Ключевые ограничения и инварианты

- Страницы `/obch1`, `/obch2` и `GET /api/students` без логина/пароля — локальная сеть; кнопка «Обновить» без ключей.
- `PERCO_TOKEN` только на бэкенде, в `window.APP_CONFIG` не попадает.
- `online + offline + unknown === total`, `unknown` = не `online` и не `offline` (включая `undefined`/`null` из старого кэша); `state.notice` снимается при успешном `fetchData()` с новым `lastUpdate`, чтобы сообщение `429` не залипало.
- Ручной `POST /api/students/update`: `202` (старт), `409` (уже идёт, приоритет), `429` (`Retry-After`, `retryAfterSec`); пауза `UPDATE_COOLDOWN_MINUTES` (30 мин) только на ручной вызов, фоновый интервал не блокируется.
- Секреты `.env`, ФИО, комнаты и выгрузки событий не попадают в Git, спеку и постоянные логи; `*.db.json` и `.perco-test-webhook.log` в `.gitignore`.
- Тестов, линтера и CI нет; `npm run check` — пофайловый `node --check`. Не импортировать `percoService` для пассивных проверок: он сразу идёт в боевой PERCo и пишет `.env`/`students.db.json`.

## Вне объёма / отложено

Авторизация страниц и API, скрытие `stack` в ошибках, лимит тела `express.json`, `x-powered-by`, заголовки безопасности, `HOST`; отказ от перезаписи `.env` (`updateEnvToken`); атомарная запись `students.db.json` через temp-файл; проверка webhook `user:staff:*`; бессрочные SDK-ключи `sk_****`.
