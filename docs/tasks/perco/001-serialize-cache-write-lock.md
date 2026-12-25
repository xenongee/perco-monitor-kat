---
id: "001"
title: "Сериализовать запись кэша и ввести общий лок обновлений"
status: completed
priority: high
effort: medium
phase: wave-1
group: perco
dependencies: []
touches: ["perco", "db"]
context:
  - docs/specs/statuses-cooldown-and-pass-events.md
  - docs/architecture.md
  - src/services/percoService.js
  - src/services/dbService.js
  - src/config.js
tags: ["perco", "cache", "concurrency"]
verify:
  - type: bash
    run: "npm run check"
  - type: assert
    check: "Запись students.db.json из обработчика событий и фоновых функций идёт через одну очередь промисов в percoService; формат dbService.write() не меняется"
  - type: assert
    check: "Пока событие применяется и пишется в файл, фоновое обновление не перетирает его устаревшим снимком; пакетное применение сверяет свежесть lastEvent"
created_at: 2026-12-24
completed_at: 2026-12-24
---

# Сериализовать запись кэша и ввести общий лок обновлений

## Objective

Подготовить основу Фазы 3 для безопасной записи статусов из нескольких источников: все вызовы `dbService.write()` (фоновый цикл и будущий обработчик `/api/event`) должны идти через одну очередь промисов в `percoService`, а фоновое обновление и обработчик событий не должны писать одновременно. Формат `students.db.json` и `dbService.write()` не меняются.

## Tasks

- [x] В `percoService` добавить очередь записи (цепочка промисов), через которую проходят все вызовы `dbService.write(this.studentsData)`.
- [x] Добавить общий лок/флаг занятости, который используют фоновое обновление и обработчик событий (обработчик применяет событие и пишет файл, удерживая лок; фоновый цикл не стартует, пока лок занят, либо ждёт его освобождения по правилам спеки).
- [x] При пакетном применении событий в фоне сверять `lastEvent.time` с текущим значением перед перезаписью (событие, применённое во время `await` цикла, не должно быть затёрто старым снимком).
- [x] Убедиться, что `getStudents()` во время `isUpdating` по-прежнему отдаёт данные из файла/памяти без гонок.
- [x] Оставить формат `dbService.write()` (`{}` -> дамп) без изменений.

## Acceptance Criteria

- `npm run check` завершается с кодом 0.
- Все вызовы `dbService.write()` в `src/services/percoService.js` идут через одну очередь; поиск по `dbService.write` не находит обходных вызовов.
- Два параллельных вызова записи не приводят к смешанному снимку файла: проверить на синтетическом сценарии (например, временный `node -e` с моком/очередью без боевого PERCo).
- Формат `students.db.json` остался объектом `{ "<id>": { ...student } }`.
