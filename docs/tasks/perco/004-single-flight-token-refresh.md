---
id: "004"
title: "Сделать single-flight перевыпуск токена и проброс auth-ошибок карточек"
status: completed
priority: high
effort: medium
phase: wave-2
group: perco
dependencies: ["001"]
touches: ["perco"]
context:
  - docs/specs/statuses-cooldown-and-pass-events.md
  - docs/decisions.md
  - src/services/percoService.js
  - src/config.js
tags: ["perco", "auth"]
verify:
  - type: bash
    run: "npm run check"
  - type: assert
    check: "Параллельные запросы с 401 ждут один общий промис обновления токена и получают один POST /api/system/auth на весь сбой"
  - type: assert
    check: "Запрос, чей 401 пришёл после смены токена, повторяется без второго refresh (сравнение использованного токена с текущим)"
  - type: assert
    check: "Повтор одного запроса после 401 выполняется внутри _fetch, кроме самого /api/system/auth; fallback-обновление в _checkServerStateAndToken не делает второй refresh"
  - type: assert
    check: "Auth-ошибка из пачки карточек не превращается в тихий null и не усекает ростер"
created_at: 2026-12-24
completed_at: 2026-12-24
---

# Сделать single-flight перевыпуск токена и проброс auth-ошибок карточек

## Objective

Закрыть гонку перевыпуска токена PERCo при длинных интервалах (6 ч / 2 ч) и пачечных запросах карточек: один общий промис обновления, один повтор запроса в `_fetch`, без второго `POST /api/system/auth` из `_checkServerStateAndToken`, с защитой от `bruteDetected: true`.

## Tasks

- [x] Вынести перевыпуск токена в single-flight промис в `PercoService`: все параллельные `401` ждут его результат; после завершения промис сбрасывается.
- [x] В `_fetch` при `401` (кроме пути `/api/system/auth`): если использованный токен уже сменился — повторить запрос с текущим токеном без refresh; иначе дождаться/запустить single-flight refresh и повторить один раз.
- [x] Убрать fallback `_getNewToken()` из `_checkServerStateAndToken` (или не вызывать его, если refresh уже произошёл в `_fetch`), сохранить `return` после успешного обновления и убрать ложный лог ошибки.
- [x] Убедиться, что auth-ошибка из пачечного получения карточек не превращается в `null`/удаление студента (в задаче уже есть `failedCards`, но проверить, что ошибка после пачечного `catch` доходит до повтора/прерывания корректно).
- [x] Не менять `updateEnvToken()` и формат `.env`.

## Acceptance Criteria

- `npm run check` завершается с кодом 0.
- При старте с протухшим токеном и нескольких параллельных запросах в логе ровно один `New Auth token created` и один `POST /api/system/auth`.
- Запрос, получивший `401` после уже выполненного refresh, повторяется без нового `POST /api/system/auth`.
- Ростер не усекается при `401`/`500` на карточке.
- `updateEnvToken()` продолжает работать как раньше (токен пишется в `.env`).
