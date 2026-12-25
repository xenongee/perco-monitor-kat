---
id: "003"
title: "Разделить опрос на syncRoster (6 ч) и reconcileEvents (2 ч) с пагинацией"
status: completed
priority: high
effort: large
phase: wave-2
group: perco
dependencies: ["001"]
touches: ["perco"]
context:
  - docs/specs/statuses-cooldown-and-pass-events.md
  - docs/architecture.md
  - src/services/percoService.js
  - src/config.js
tags: ["perco", "sync"]
verify:
  - type: bash
    run: "npm run check"
  - type: assert
    check: "syncRoster() и reconcileEvents() разделены; план: 6 ч и 2 ч по умолчанию; ROSTER_SYNC_HOURS/EVENTS_SYNC_HOURS: отсутствующее/нечисловое/<=0/переполнение -> дефолт"
  - type: assert
    check: "Ручной POST /api/students/update и старт запускают обе функции последовательно под общим локом; периодические триггеры при занятом локе coalesce (отложенный запуск), а не пропускаются"
  - type: assert
    check: "syncRoster() не сбрасывает статусы выживших в unknown, новичкам ставит unknown; файл пишется только в полном цикле с reconcileEvents(); плановый syncRoster без reconcile копит состав в памяти"
  - type: assert
    check: "reconcileEvents() тянет события с пагинацией (окно dateBegin/dateEnd заморожено на все страницы, условие окончания — records/пустая страница), а не одним rows: 32000"
created_at: 2026-12-24
completed_at: 2026-12-24
---

# Разделить опрос на syncRoster (6 ч) и reconcileEvents (2 ч) с пагинацией

## Objective

Перевести фоновую синхронизацию с полного цикла раз в 5 минут на гибридную схему из Фазы 3 спеки: `syncRoster()` раз в 6 ч (состав и комнаты) и `reconcileEvents()` раз в 2 ч (события прохода), с пагинацией событий, разумным парсингом интервалов, coalesce периодических триггеров и общим локом с обработчиком `/api/event`.

## Tasks

- [x] В `config.js` добавить `rosterSyncHours`/`eventsSyncHours` (6/2) с тем же правилом парсинга, что у `UPDATE_COOLDOWN_MINUTES`: отсутствующее/нечисловое/`<= 0`/больше разумного потолка (таймер 32-битный, >596 ч) -> дефолт.
- [x] Выделить `syncRoster()` (только `_getAllStudentsInfo` + merge; статусы выживших сохраняются, новичкам `unknown`; без записи файла, если не в паре с reconcile) и `reconcileEvents()` (события + расчёт статусов по `zones.enter`/`exit`, остальным `unknown` + запись файла и `lastSuccessfulUpdate` только в полном успешном цикле).
- [x] `reconcileEvents()`: пагинация `/api/accessReports/events` по `page`; заморозить `dateBegin`/`dateEnd` на все страницы; условие окончания — `records`/пустая страница; не использовать `total` как общее число записей.
- [x] Ручной POST и старт: `syncRoster()` + `reconcileEvents()` последовательно под общим локом (результат попытки — `started`/`busy`/`cooldown`, как в Фазе 1); `startManualUpdate` больше не вызывает `updateAllData()` напрямую.
- [x] Периодические триггеры (6 ч/2 ч): если лок занят — поставить один отложенный запуск (coalesce) и выполнить после освобождения, а не пропускать до следующего периода.
- [x] Обработчик `/api/event` использует тот же лок/очередь записи (задача 001).
- [x] Сохранить текущий интервал ручного обновления (кнопка) и настраиваемую паузу 30 мин.

## Acceptance Criteria

- `npm run check` завершается с кодом 0.
- `ROSTER_SYNC_HOURS=abc`/`0`/`-1`/`9999` -> дефолт 6 ч (аналогично `EVENTS_SYNC_HOURS`), никакого `setInterval(..., 1)`.
- В логе старта видны раздельные циклы; ручной POST запускает оба последовательно; повторный клик — `409`/`429`.
- `syncRoster()` без reconcile не пишет файл и не меняет статусы выживших на `unknown`.
- `reconcileEvents()` при `records` больше `rows` проходит все страницы (проверить счётчиком запросов/строк на живом PERCo) и не дублирует/не пропускает события.
- После старта/ручного обновления `lastSuccessfulUpdate` обновляется только после полного успешного цикла.
