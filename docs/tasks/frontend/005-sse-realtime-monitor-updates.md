---
id: "005"
title: "Добавить SSE-поток и обновление открытых страниц в реальном времени"
status: completed
priority: medium
effort: medium
phase: wave-2
group: frontend
dependencies: ["002", "003"]
touches: ["frontend", "api", "perco"]
context:
  - docs/specs/statuses-cooldown-and-pass-events.md
  - docs/architecture.md
  - static/js/studentsRender.js
  - src/routes/apiRoutes.js
  - src/controllers/apiController.js
  - src/services/percoService.js
  - views/monitor.html
tags: ["frontend", "sse"]
verify:
  - type: bash
    run: "npm run check"
  - type: assert
    check: "SSE-эндпоинт находится под /api (например GET /api/events/stream), не перехватывается pagesRoutes как /:hostel"
  - type: assert
    check: "После записи нового статуса (событие /api/event или полный цикл) открытая страница обновляет данные без ручного нажатия и без ожидания 5 минут"
  - type: assert
    check: "При закрытии вкладки сервер удаляет клиента по close (реестр не растёт); heartbeat-комментарии идут; на клиенте reconnect при обрыве"
  - type: assert
    check: "5-минутный поллинг и перезагрузка раз в 12 часов сохранены как фолбэк"
created_at: 2026-12-24
completed_at: 2026-12-24
---

# Добавить SSE-поток и обновление открытых страниц в реальном времени

## Objective

Добавить лёгкий поток Server-Sent Events без новых зависимостей, чтобы после приёма события прохода (`/api/event`) или фонового обновления открытые страницы монитора перечитывали `GET /api/students` сразу, а не ждали до 5 минут. Поллинг остаётся фолбэком.

## Tasks

- [x] В `percoService` (или отдельном модуле без побочных эффектов) держать реестр SSE-клиентов и метод `broadcastUpdate()`; вызывать его после успешной записи статуса (и после полного цикла синхронизации).
- [x] Добавить эндпоинт под `/api` (например `GET /api/events/stream`) с `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`, `res.flushHeaders()`; отправлять событие-уведомление (не данные), например `event: update\ndata: {}\n\n`.
- [x] Удалять клиента из реестра на `req.close`; отправлять heartbeat-комментарий (`: ping\n\n`) раз в 20–30 с; при ошибке записи в сокет тоже чистить реестр.
- [x] Разместить маршрут до `pagesRoutes` (в `apiRoutes`, монтируется на `/api`), чтобы `/api/events/stream` не уходил в `/:hostel`.
- [x] В `static/js/studentsRender.js`: открыть `EventSource('/api/events/stream')`, на событие `update` вызывать `fetchData()`; при `onerror` — переподключение (EventSource делает это сам, но не дублировать соединения); закрыть поток при `beforeunload`.
- [x] Сохранить текущий 5-минутный `setInterval(fetchData, ...)` и 12-часовую перезагрузку как фолбэк.
- [x] Не транслировать в SSE ПДн/данные студентов — только сигнал «обновитесь».

## Acceptance Criteria

- `npm run check` завершается с кодом 0.
- При реальном проходе через турникет (с включёнными реакциями PERCo на `/api/event`) открытая страница обновляет статус в течение пары секунд.
- После закрытия вкладки сервер не держит соединение (реестр клиентов уменьшается; повторные события не падают на мёртвый сокет).
- `EventSource` переподключается после обрыва сети/рестарта сервера; при недоступном SSE страница продолжает обновляться по 5-минутному опросу.
- В `window.APP_CONFIG` и потоке SSE не появляются `PERCO_TOKEN` и ПДн.
