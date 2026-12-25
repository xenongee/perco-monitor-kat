---
id: "002"
title: "Принимать POST /api/event: парсер, фильтр event_type 17 и валидация"
status: completed
priority: high
effort: medium
phase: wave-1
group: api
dependencies: ["001"]
touches: ["api", "perco"]
context:
  - docs/specs/statuses-cooldown-and-pass-events.md
  - docs/architecture.md
  - src/routes/apiRoutes.js
  - src/controllers/apiController.js
  - src/services/percoService.js
  - src/config.js
  - src/index.js
tags: ["api", "events"]
verify:
  - type: bash
    run: "npm run check"
  - type: assert
    check: "POST /api/event с телом application/x-www-form-urlencoded и сырым JSON отвечает 200; при event_type !== 17 (131072, 5107, 5108, 31) — 200 без изменения статусов"
  - type: assert
    check: "Событие event_type=17 с известным user_id и access_zone_id2 из zones.byId обновляет currentStatus/lastEvent студента и пишет в файл через очередь из задачи 001"
  - type: assert
    check: "Невалидные события (неизвестный user_id, не парсится время, время в будущем, зона вне zones.byId, событие старше сохранённого lastEvent, дубль id) отбрасываются с логом без ПДн и не меняют состояние"
created_at: 2026-12-24
completed_at: 2026-12-24
---

# Принимать POST /api/event: парсер, фильтр event_type 17 и валидация

## Objective

Реализовать постоянный обработчик входящих push-событий PERCo по контракту из Фазы 2 спеки: быстрый ответ `200`, разбор `application/x-www-form-urlencoded` с сырым JSON, обработка только `event_type === 17`, валидация и обновление статуса студента с записью через очередь из задачи 001. Временный диагностический приёмник в прод не входит.

## Tasks

- [x] Подключить на маршруте `POST /api/event` парсер `express.text({ type: 'application/x-www-form-urlencoded' })` (текущий `express.json()` не разберёт тело PERCo) и проверять `typeof req.body === 'string'` перед `JSON.parse`.
- [x] В `apiRoutes.js` раскомментировать/добавить `POST /api/event`, в `apiController.js` реализовать `handleEvent`: быстрый `200` до тяжёлых операций, ошибки парсинга — `400`/лог без ПДн.
- [x] В `percoService` реализовать `applyExternalEvent(payload)`: фильтр `event_type === 17` (остальные типы — `200` без изменений), валидация `user_id` в `studentsData`, парсинг `time_label`, отсечение событий позже `now + допуск`, зона по `access_zone_id2` через `zones.byId`, отсечение событий старше сохранённого `lastEvent.time`, дедупликация по `id` (множество id в памяти).
- [x] Обновлять `currentStatus` через `determineStudentStatus` (по `lastEvent.to`), `lastEvent = { time, from, to }`; у нового пользователя без `lastEvent` событие принимается.
- [x] Записывать изменения в `students.db.json` через очередь записи из задачи 001; не логировать ФИО/карты/`user_id`.
- [x] Убедиться, что старый временный `tools/perco-test-server.js` не подключён к приложению.

## Acceptance Criteria

- `npm run check` завершается с кодом 0.
- Ручной `curl`/PowerShell `POST` с телом `{"id":...,"event_type":17,"user_id":<известный>,"time_label":"...","access_zone_id1":4,"access_zone_id2":1}` и заголовком `Content-Type: application/x-www-form-urlencoded` меняет статус студента на `offline` (зона 1) в `GET /api/students` без фонового цикла.
- `event_type` 131072/5107/5108/31 — ответ `200`, статусы и файл не изменились.
- Событие с `user_id`, которого нет в `studentsData`, — отброшено с логом без ПДн, состояние не изменилось.
- Событие с `access_zone_id2 = 2` (Техникум) даёт `offline`, а не отбрасывается.
- Повторная отправка того же события не перезаписывает `lastEvent`/файл.
