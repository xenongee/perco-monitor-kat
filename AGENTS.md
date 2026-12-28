# Инструкции по репозиторию

## Запуск и проверка
- Среда: Node.js >= 20.6 (нативный `fetch`, `node --env-file .env`),
  CommonJS, Express 5, фронтенд на Vanilla JS без сборки.
- Запускать из корня: `dir()` в `src/utils/helpers.js` резолвит пути от корня,
  а `.env` ищется относительно текущего `CWD`.
- `npm start` — обычный запуск (`PORT` из `.env` или `3000`).
- `npm run dev` — `nodemon` (игнорирует `*.db.json` и `*.db.json.tmp`).
- `npm run check` — безопасная проверка синтаксиса: `node --check` по каждому
  JS-файлу отдельно, без запуска модулей и обращений к PERCo API.
- Тестов, линтера и CI нет; не добавлять их и лишние зависимости без запроса.

## Архитектура и грабли рантайма
Подробные потоки данных, схемы и контракты — в `docs/architecture.md`,
принятые решения — в `docs/decisions.md`.

- `src/services/percoService.js` — синглтон с побочным эффектом в конструкторе
  (`init()`): не импортировать для пассивных проверок `percoService`,
  `apiController`, `apiRoutes`, `src/index.js`.
- Без валидного `.env` упадёт `src/config.js`, а с ним сразу пойдут боевые
  запросы к PERCo и запись на диск.
- При `HTTP 401` токен перевыпускается по single-flight (один общий промис)
  и **перезаписывается прямо в `.env`** (`PERCO_TOKEN=...`, LF).
- Webhook `POST /api/event`: `Content-Type: application/x-www-form-urlencoded`,
  но внутри — сырой JSON (`express.text` + `JSON.parse`).
- Ловушка PERCo: `access_zone_id1/2` статичны; направление берётся строго
  из `config.properties.zones.readers` по `(device_id, resource_number)`.
- Порог актуальности — **14 дней**: `online`/`offline` только по общежитским
  проходам; проход через Техникум статус не меняет.
- `getStudents()` всегда читает из памяти и фильтрует общежитие по `startsWith`
  (поле «Общежитие» в PERCo содержит адрес в скобках).
- Запись `students.db.json` идёт только через `_queueWrite()`: атомарно
  через `.tmp` → `fs.rename` (до 3 повторов при `EPERM`/`EBUSY`).
- При битом кэше `dbService.read()` отдаёт фиксированную безопасную ошибку;
  восстановление — полным циклом без немедленной перезаписи файла.
- SSE `GET /api/events/stream` шлёт только `event: update` / `data: {}`
  без ПДн и heartbeat `: ping` каждые 25 с.
- Клиент страхуется повторным `open` EventSource, 10-с опросом при серверном
  обновлении и 5-мин фолбэком (перезагрузка раз в 12 ч).
- Валидные маршруты: `/moroz`, `/gorko`; прочие `/:hostel` → редирект на `/`.
- UI: вендорированный `aviakat-style` 2.0.8 в `static/vendor/aviakat-style/`;
  файлы поставки не править руками.
- `src/routes/pagesRoutes.js` инъектит `<script>window.APP_CONFIG = ...</script>`
  перед `</body>` в `views/monitor.html`.
- Ассеты подключены относительно (`static/...`), страница монитора работает
  только в корне URL (`/:hostel`).

## Секреты и персональные данные (PII)
- Обязательные ключи `.env`: `PERCO_URL`, `PERCO_LOGIN`, `PERCO_PASSWORD`.
  Опциональные: `PORT`, `PERCO_TOKEN`, `UPDATE_COOLDOWN_MINUTES` (по умолчанию 30 мин).
- Никогда не читать и не выводить значения `.env` в чат, логи, примеры и коммиты.
- Не коммитить `*.db.json`, `*.db.json.tmp`, `.perco-test-webhook.log` и отладочные
  выгрузки (`eventsResponse.json`, `studentsDataDebug.json`) — там ФИО, ID, комнаты.

## Git и публикация
- Основная ветка: `main`. Remote `origin` настроен на `fetch` из внутреннего Forgejo и одновременный `push` сразу в два репозитория (два `pushurl`):
  - Forgejo: `http://ivc-dev:8081/adminl/perco-monitor.git` (Git SSH отключён; HTTP-авторизация через глобальный GCM на хост `http://ivc-dev:8081` — не включать `credential.useHttpPath=true`).
  - GitHub (также доступен отдельно как remote `github`): `https://github.com/xenongee/perco-monitor-kat.git`.
- Перед Forgejo на `ivc-dev:8081` стоит `nginx` с лимитом тела запроса **~1 МиБ**: если крупный пуш падает с `RPC failed; HTTP 413`, отправлять коммиты в Forgejo частями меньше 1 МиБ (`git push http://ivc-dev:8081/adminl/perco-monitor.git <sha>:refs/heads/main`, затем обычный `git push`).
