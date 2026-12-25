---
id: "007"
title: "Обновить readme и AGENTS под Фазу 3 и события /api/event"
status: completed
priority: medium
effort: small
phase: wave-3
group: docs
dependencies: ["003", "004", "005"]
touches: []
context:
  - readme.md
  - AGENTS.md
  - docs/specs/statuses-cooldown-and-pass-events.md
  - docs/architecture.md
  - docs/decisions.md
tags: ["docs"]
verify:
  - type: bash
    run: "npm run check"
  - type: assert
    check: "readme.md описывает новые опциональные ключи .env (UPDATE_COOLDOWN_MINUTES, ROSTER_SYNC_HOURS, EVENTS_SYNC_HOURS), настройку реакций PERCo на /api/event и обезличенную схему запроса (POST, application/x-www-form-urlencoded с сырым JSON, event_type 17)"
  - type: assert
    check: "AGENTS.md отражает гибридный опрос 6 ч / 2 ч, постоянный /api/event, SSE и актуальные инварианты; устаревшие места про опрос раз в 5 минут и отсутствие событий убраны"
  - type: assert
    check: "В документации нет реальных ФИО, user_id, номеров карт и значений из .env"
created_at: 2026-12-24
---

# Обновить readme и AGENTS под Фазу 3 и события /api/event

## Objective

Синхронизировать живую документацию с реализованной Фазой 3: описать новые переменные `.env`, настройку реакций PERCo на `/api/event`, формат входящего запроса и новую схему синхронизации, чтобы следующая сессия не опиралась на устаревшие сведения.

## Tasks

- [x] `readme.md`: добавить `UPDATE_COOLDOWN_MINUTES`, `ROSTER_SYNC_HOURS`, `EVENTS_SYNC_HOURS` в список `.env`; описать настройку реакций PERCo («Реакции на события» → «Выполнить http-запрос» → `/api/event`) и обезличенную схему запроса (`POST`, `application/x-www-form-urlencoded`, сырой JSON, только `event_type` 17 обрабатывается). — строки 21–23, 39, 56–59.
- [x] `readme.md`: упомянуть SSE-обновление страниц и что 5-минутный опрос остаётся фолбэком. — строка 39; гарантия `lastSuccessfulUpdate`/SSE только при успешной записи — строка 40.
- [x] `AGENTS.md`: обновить раздел про синхронизацию (гибрид: `syncRoster` 6 ч, `reconcileEvents` 2 ч, `/api/event`, SSE, очередь записи, single-flight токена); убрать/поправить устаревшие утверждения про «полную синхронизацию каждые 5 минут» и «статус не задан».
- [x] `AGENTS.md`: отметить, что `tools/perco-test-server.js` (если остался) — только dev-инструмент, и что его лог в `.gitignore`. — файл удалён из репозитория; упоминания убраны из `AGENTS.md`/`architecture.md`/спеки; `.perco-test-webhook.log` остаётся в `.gitignore`.
- [x] Проверить, что `docs/architecture.md` и `docs/decisions.md` соответствуют итоговому коду (при расхождениях поправить). — `architecture.md`: строка приёмника и примечание к `check` убраны; `decisions.md`: добавлена запись волны 3 (реакции, приёмник, гарантия записи); спека: таблица триггеров, номер строки поллинга (453), ссылки на приёмник.
- [x] Убедиться, что в документации нет реальных ПДн и секретов. — схемы обезличены; ФИО, `user_id`, номера карт и значения `.env` отсутствуют.

## Acceptance Criteria

- `npm run check` завершается с кодом 0.
- `readme.md` и `AGENTS.md` описывают актуальные переменные `.env`, `/api/event`, SSE и интервалы 6 ч/2 ч.
- Нет упоминаний старых 5-минутных полных синхронизаций как текущего поведения (только как фолбэк поллинга на клиенте).
- В документации отсутствуют реальные ФИО, `user_id`, номера карт и значения `.env`.
