/**
 * Скрипт отображения списка студентов на странице монитора.
 */
const statuses = window.APP_CONFIG.statuses;
const state = {
    students: null,
    isLoading: false,
    error: null,
    notice: null,
    noticeKind: null,
    serverUpdating: false,
    serverUpdateKind: null,
    counts: null,
    lastUpdate: null,
    viewMode: 'list',
    nameMode: 'full',
};

const studentsListElement = document.querySelector('.students-list');
const studentTemplate = document.querySelector('.student-template');
const updateButton = document.querySelector('.update-button');
const lastUpdateElement = document.querySelector('.last-update');
const studentsCountElement = document.querySelector('.students-count');
const viewModeButton = document.querySelector('.view-mode');
const nameModeButton = document.querySelector('.name-mode');
const selectedHostel = window.location.pathname.substring(1);
let fetchSeq = 0;
let renderedListSnapshot = null;

const STATUS_META = {
    [statuses.online]: { icon: '🟢', label: 'Присутствует' },
    [statuses.offline]: { icon: '🔴', label: 'Отсутствует' },
    [statuses.unknown]: { icon: '🟡' },
};

/**
 * Запуск ручного обновления данных в фоне и обработка ответов 202/409/429
 * @returns {Promise<void>}
 */
async function forceUpdate() {
    state.isLoading = true;
    renderMonitor();
    let fetchedAfterBusy = false;

    try {
        const updateResponse = await fetch('/api/students/update', { method: 'POST' });
        state.error = null;

        if (updateResponse.status === 429) {
            const payload = await updateResponse.json().catch(() => ({}));
            const retryMin = payload.retryAfterSec ? Math.ceil(payload.retryAfterSec / 60) : '?';
            state.noticeKind = 'cooldown';
            state.notice = `Обновление уже запускалось недавно. Повторить можно через ~${retryMin} мин.`;
        } else if (updateResponse.status === 409) {
            state.noticeKind = 'busy';
            state.notice = 'Идёт обновление данных — повторите позже.';
            await fetchData();
            fetchedAfterBusy = true;
        } else if (updateResponse.status === 202 || updateResponse.ok) {
            state.noticeKind = 'started';
            state.notice = 'Запущено обновление данных...';
            state.serverUpdating = true;
            state.serverUpdateKind = 'full';
        } else {
            throw new Error(`Update request failed: ${updateResponse.status} ${updateResponse.statusText}`);
        }
    } catch (e) {
        state.error = e;
        console.error(e);
    } finally {
        if (!fetchedAfterBusy) {
            state.isLoading = false;
            renderMonitor();
        }
    }
}

/**
 * Получение списка студентов и серверного состояния обновления
 * @returns {Promise<void>}
 */
async function fetchData() {
    const seq = ++fetchSeq;
    if (!state.isLoading) {
        state.isLoading = true;
        renderMonitor();
    }

    try {
        const dataPath = `/api/students?hostel=${selectedHostel}`;
        const response = await fetch(dataPath);

        if (!response.ok) {
            throw new Error(`Fetching '${dataPath}' failed: ${response.status} ${response.statusText}`);
        }

        const responsePayload = await response.json();
        if (seq !== fetchSeq) return;
        if (!responsePayload || !responsePayload.meta || !responsePayload.data) {
            console.warn('!> Invalid response structure:', responsePayload);
            state.error = new Error('Invalid response structure from server');
        } else {
            const meta = responsePayload.meta;
            const previousLastUpdate = state.lastUpdate ? new Date(state.lastUpdate).getTime() : 0;
            const nextLastUpdate = meta.lastUpdate ? new Date(meta.lastUpdate).getTime() : 0;
            state.students = responsePayload.data;
            state.counts = meta.counts || { total: 0, online: 0, offline: 0, unknown: 0 };
            state.lastUpdate = meta.lastUpdate;
            state.serverUpdating = Boolean(meta.isUpdating);
            state.serverUpdateKind = meta.updateKind || null;
            state.error = null;
            if (nextLastUpdate > previousLastUpdate) {
                state.notice = null;
                state.noticeKind = null;
            } else if (meta.isUpdating === false && (state.noticeKind === 'started' || state.noticeKind === 'busy')) {
                state.notice = null;
                state.noticeKind = null;
            }
        }
    } catch (e) {
        if (seq !== fetchSeq) return;
        state.error = e;
        console.error(e);
    } finally {
        if (seq === fetchSeq) {
            state.isLoading = false;
            renderMonitor();
        }
    }
}

/**
 * Разбирает время события PERCo в миллисекунды или NaN
 * @param {string} str время события
 * @returns {number} миллисекунды или NaN
 */
function parseTime(str) {
    return str ? Date.parse(String(str).trim().replace(' ', 'T')) : NaN;
}

/**
 * Преобразует дату события для отображения в тултипе.
 * @param {string} timeStr исходное время события
 * @returns {string} дата в формате DD.MM.YYYY или исходная строка
 */
function formatEventTimeDisplay(timeStr) {
    return String(timeStr ?? '').replace(/^(\d{4})-(\d{2})-(\d{2})(.*)$/, '$3.$2.$1$4');
}

/**
 * Формирует текст всплывающей подсказки для студента
 * @param {Object} student студент с полями currentStatus, lastEvent, lastAnyEvent, name
 * @returns {string} текст подсказки
 */
function formatTooltip(student) {
    const status = STATUS_META[student.currentStatus] ? student.currentStatus : statuses.unknown;
    const eventText = student.lastEvent
        ? `${formatEventTimeDisplay(student.lastEvent.time)} (${student.lastEvent.from} → ${student.lastEvent.to})`
        : null;
    const anyEventText = student.lastAnyEvent
        ? `${formatEventTimeDisplay(student.lastAnyEvent.time)} (${student.lastAnyEvent.from} → ${student.lastAnyEvent.to})`
        : null;
    const lines = [student.name];

    if (status === statuses.unknown) {
        const lastEventTime = parseTime(student.lastEvent && student.lastEvent.time);
        const anyEventTime = parseTime(student.lastAnyEvent && student.lastAnyEvent.time);
        const anyIsNewer = Boolean(anyEventText) && Number.isFinite(anyEventTime) && (
            !Number.isFinite(lastEventTime) ||
            anyEventTime > lastEventTime
        );
        if (!eventText && !anyIsNewer) {
            lines.push('Неизвестно, событий нет');
        } else {
            lines.push(eventText
                ? 'Неизвестно, нет актуального прохода через общежитие:'
                : 'Неизвестно, проходов через общежитие нет');
            if (eventText) lines.push(eventText);
        }
        if (anyIsNewer) lines.push(`Последний проход: ${anyEventText}`);
        return lines.join('\n');
    }
    lines.push(eventText
        ? `${STATUS_META[status].label}: ${eventText}`
        : `${STATUS_META[status].label}: данные отсутствуют`);
    return lines.join('\n');
}

/**
 * Собирает построчный текст тултипа для бейджа «Неизвестно» (до 15 строк).
 * @param {Object} studentsData студенты, сгруппированные по этажам и комнатам
 * @returns {string} текст тултипа или пустая строка, если список unknown пуст
 */
function buildUnknownListText(studentsData) {
    if (!studentsData) return '';
    const lines = [];
    for (const rooms of Object.values(studentsData)) {
        for (const studentsInRoom of Object.values(rooms)) {
            for (const student of studentsInRoom) {
                if (student.currentStatus !== statuses.online && student.currentStatus !== statuses.offline) {
                    lines.push(`${student.hostelRoom} — ${student.name}`);
                }
            }
        }
    }
    if (lines.length === 0) return '';
    const maxLines = 15;
    let text = lines.slice(0, maxLines).join('\n');
    if (lines.length > maxLines) {
        text += `\n…и ещё ${lines.length - maxLines}`;
    }
    return text;
}

/**
 * Собирает текст тултипа с последними событиями студентов.
 * @param {Object} studentsData студенты, сгруппированные по этажам и комнатам
 * @param {number} limit максимальное число событий
 * @returns {string} построчный текст тултипа или пустая строка
 */
function buildRecentEventsText(studentsData, limit = 10) {
    if (!studentsData) return '';
    const events = [];
    for (const rooms of Object.values(studentsData)) {
        for (const studentsInRoom of Object.values(rooms)) {
            for (const student of studentsInRoom) {
                if (!student || !student.lastEvent) continue;
                const eventTime = parseTime(student.lastEvent.time);
                if (!Number.isFinite(eventTime)) continue;
                events.push({ student, event: student.lastEvent, eventTime });
            }
        }
    }
    return events
        .sort((a, b) => b.eventTime - a.eventTime)
        .slice(0, limit)
        .map(({ student, event: ev }) =>
            `${student.hostelRoom} — ${student.name}\n${formatEventTimeDisplay(ev.time)} (${ev.from} → ${ev.to})`)
        .join('\n\n');
}

/**
 * Скрывает открытый tooltip перед пересборкой DOM.
 */
function hideStaleTooltip() {
    const pop = document.querySelector('.avi-tooltip-pop');
    if (pop && !pop.hidden) {
        pop.hidden = true;
        pop.textContent = '';
    }
}

/**
 * Перерисовывает шапку, статусы и список студентов по текущему состоянию
 */
function renderMonitor() {
    const hasStudents = Boolean(state.students && Object.keys(state.students).length > 0);

    const isUpdating = !state.error && (state.isLoading || state.serverUpdating);
    updateButton.classList.toggle('updating', isUpdating);
    const updateIcon = updateButton.querySelector('.i');
    if (updateIcon) {
        updateIcon.classList.toggle('avi-spin', isUpdating);
    }

    if (state.error) {
        lastUpdateElement.textContent = 'Ошибка получения данных: ' + state.error.message;
        if (!hasStudents) {
            hideStaleTooltip();
            studentsListElement.innerHTML = '';
            renderedListSnapshot = null;
        }
        return;
    }

    if (state.serverUpdating) {
        const updatingText = state.serverUpdateKind === 'full'
            ? 'Идёт полное обновление данных...'
            : state.serverUpdateKind === 'events'
                ? 'Идёт сверка проходов...'
                : 'Идёт обновление списка жильцов...';
        lastUpdateElement.textContent = updatingText;
    } else if (state.notice) {
        lastUpdateElement.textContent = state.notice;
    } else if (!hasStudents) {
        lastUpdateElement.textContent = 'Нет данных о студентах';
    } else {
        lastUpdateElement.innerHTML = state.lastUpdate
            ? `Последнее обновление: <b>${new Date(state.lastUpdate).toLocaleString()}</b>`
            : '...';
    }

    if (!hasStudents) {
        hideStaleTooltip();
        studentsCountElement.textContent = 'Общежитие пустое или данные загружаются...';
        studentsListElement.innerHTML = '<div class="empty-state">Студентов нет</div>';
        renderedListSnapshot = null;
        return;
    }

    const counts = state.counts || { total: 0, online: 0, offline: 0, unknown: 0 };
    studentsCountElement.innerHTML =
        `<span class="avi-badge">Всего: <b>${counts.total}</b></span>` +
        `<span class="avi-badge" data-tone="success">В здании: <b>${counts.online}</b></span>` +
        `<span class="avi-badge" data-tone="error">Не в здании: <b>${counts.offline}</b></span>` +
        `<span class="avi-badge" data-tone="warning">Неизвестно: <b>${counts.unknown}</b></span>`;
    hideStaleTooltip();

    const totalBadge = studentsCountElement.querySelector('.avi-badge:not([data-tone])');
    const recentText = buildRecentEventsText(state.students);
    if (totalBadge && recentText) {
        totalBadge.classList.add('avi-tooltip');
        totalBadge.setAttribute('tabindex', '0');
        totalBadge.setAttribute('data-tooltip', recentText);
    }

    const unknownBadge = studentsCountElement.querySelector('.avi-badge[data-tone="warning"]');
    const unknownText = buildUnknownListText(state.students);
    if (unknownBadge && unknownText) {
        unknownBadge.classList.add('avi-tooltip');
        unknownBadge.setAttribute('tabindex', '0');
        unknownBadge.setAttribute('data-tooltip', unknownText);
    }

    renderStudentsListIfChanged();
}

/**
 * Перерисовывает список только при изменении данных или режима отображения,
 * чтобы не сбрасывать прокрутку на каждом ответе fetchData().
 */
function renderStudentsListIfChanged() {
    const snapshot = JSON.stringify(state.students) + '\u0000' + state.viewMode + '\u0000' + state.nameMode;
    if (snapshot === renderedListSnapshot) return;
    renderedListSnapshot = snapshot;
    renderStudentsList(state.students);
}

/**
 * Сокращает ФИО для строк списка.
 * @param {string} fullName полное имя студента
 * @returns {string} сокращённое имя или исходная строка
 */
function formatShortName(fullName) {
    const parts = String(fullName || '').trim().split(/\s+/).filter(Boolean);
    if (parts.length >= 3) {
        return `${parts[0]} ${parts[1].charAt(0)}. ${parts[2].charAt(0)}.`;
    }
    if (parts.length === 2) {
        return `${parts[0]} ${parts[1].charAt(0)}.`;
    }
    return parts[0] || '';
}

/**
 * Распределяет комнаты этажа между двумя подколонками без разрыва комнат.
 * @param {Array<Array<Object>>} roomGroups студенты, сгруппированные по комнатам
 * @returns {Array<Array<Array<Object>>>} две подколонки с группами комнат
 */
function splitRoomsIntoTwoColumns(roomGroups) {
    if (roomGroups.length < 2) {
        return [roomGroups.slice(), []];
    }
    const total = roomGroups.reduce((sum, students) => sum + students.length, 0);
    let splitIndex = 1;
    let bestDifference = total;
    let currentCount = 0;
    for (let index = 1; index < roomGroups.length; index++) {
        currentCount += roomGroups[index - 1].length;
        const difference = Math.abs(total - 2 * currentCount);
        if (difference < bestDifference) {
            bestDifference = difference;
            splitIndex = index;
        }
    }
    return [roomGroups.slice(0, splitIndex), roomGroups.slice(splitIndex)];
}

/**
 * Применяет режим отображения списка.
 * @param {string} mode запрашиваемый режим отображения
 */
function applyViewMode(mode) {
    state.viewMode = mode === 'columns' ? 'columns' : 'list';
    const isColumns = state.viewMode === 'columns';
    viewModeButton.querySelector('.viewList').classList.toggle('avi-hidden', isColumns);
    viewModeButton.querySelector('.viewColumns').classList.toggle('avi-hidden', !isColumns);
    viewModeButton.querySelector('.view-mode-label').textContent = isColumns ? 'Столбцом' : 'Списком';
    viewModeButton.setAttribute('data-tooltip', isColumns ? 'Переключить на список' : 'Переключить на столбец');
}

/**
 * Переключает режим списка и сохраняет выбор.
 */
function toggleViewMode() {
    applyViewMode(state.viewMode === 'list' ? 'columns' : 'list');
    localStorage.setItem('viewMode', state.viewMode);
    if (state.students && Object.keys(state.students).length > 0) {
        renderStudentsListIfChanged();
    } else {
        renderMonitor();
    }
}

/**
 * Применяет формат отображения ФИО в строках списка.
 * @param {string} mode запрашиваемый формат ('full' | 'short')
 */
function applyNameMode(mode) {
    state.nameMode = mode === 'short' ? 'short' : 'full';
    const isShort = state.nameMode === 'short';
    nameModeButton.querySelector('.name-mode-label').textContent = isShort ? 'Неполное ФИО' : 'Полное ФИО';
    nameModeButton.setAttribute('data-tooltip', isShort ? 'Показывать полное ФИО' : 'Сокращать ФИО');
}

/**
 * Переключает формат ФИО и сохраняет выбор.
 */
function toggleNameMode() {
    applyNameMode(state.nameMode === 'full' ? 'short' : 'full');
    localStorage.setItem('nameMode', state.nameMode);
    if (state.students && Object.keys(state.students).length > 0) {
        renderStudentsListIfChanged();
    } else {
        renderMonitor();
    }
}

/**
 * Рендерит список студентов по этажам и комнатам
 * @param {Object} studentsData студенты, сгруппированные по этажам и комнатам
 */
function renderStudentsList(studentsData) {
    hideStaleTooltip();
    studentsListElement.innerHTML = '';

    const appendStudent = (container, studentsInRoom, index) => {
        const student = studentsInRoom[index];
        const lastIndex = studentsInRoom.length - 1;
        const fragment = studentTemplate.content.cloneNode(true);
        const studentDiv = fragment.querySelector('.info');
        const roomEl = studentDiv.querySelector('.student-room');
        const nameEl = studentDiv.querySelector('.student-name');
        const statusEl = studentDiv.querySelector('.student-status');
        const statusKey = STATUS_META[student.currentStatus] ? student.currentStatus : statuses.unknown;

        if (studentsInRoom.length > 1) {
            if (index < lastIndex) studentDiv.classList.add('same-room');
            if (index > 0) studentDiv.classList.add('room-cont');
        }

        studentDiv.dataset.status = statusKey;
        studentDiv.setAttribute('data-tooltip', formatTooltip(student));
        roomEl.textContent = student.hostelRoom;
        nameEl.textContent = state.nameMode === 'short' ? formatShortName(student.name) : student.name;
        statusEl.textContent = STATUS_META[statusKey].icon;
        container.appendChild(fragment);
    };

    for (const [floor, rooms] of Object.entries(studentsData)) {
        const colDiv = document.createElement('div');
        colDiv.className = 'col';

        const colHeader = document.createElement('div');
        colHeader.className = 'col-header avi-truncate';
        colHeader.textContent = `Этаж ${floor}`;
        colDiv.appendChild(colHeader);

        const colBody = document.createElement('div');
        colBody.className = 'col-body avi-scroll';
        colDiv.appendChild(colBody);

        const roomGroups = Object.values(rooms);
        if (state.viewMode === 'columns') {
            const grid = document.createElement('div');
            grid.className = 'col-grid';
            const columns = splitRoomsIntoTwoColumns(roomGroups);
            columns.forEach((columnGroups) => {
                const subColumn = document.createElement('div');
                subColumn.className = 'sub-col';
                columnGroups.forEach((studentsInRoom) => {
                    studentsInRoom.forEach((student, index) => appendStudent(subColumn, studentsInRoom, index));
                });
                grid.appendChild(subColumn);
            });
            colBody.appendChild(grid);
        } else {
            roomGroups.forEach((studentsInRoom) => {
                studentsInRoom.forEach((student, index) => appendStudent(colBody, studentsInRoom, index));
            });
        }

        studentsListElement.appendChild(colDiv);
    }
}

/**
 * Инициализирует режим списка, SSE-подписку, таймеры и первичную загрузку данных
 */
function init() {
    const savedViewMode = localStorage.getItem('viewMode');
    applyViewMode(savedViewMode);
    const savedNameMode = localStorage.getItem('nameMode');
    applyNameMode(savedNameMode);

    // SSE: сигнал «обновитесь» — сразу перечитываем данные; повторный open лечит пропущенный сигнал,
    // 10-с опрос страхует во время серверного обновления, 5-мин опрос и 12-ч перезагрузка — фолбэк.
    const eventsSource = new EventSource('/api/events/stream');
    let firstSseOpen = true;
    eventsSource.addEventListener('update', () => fetchData());
    eventsSource.addEventListener('open', () => {
        if (firstSseOpen) {
            firstSseOpen = false;
        } else {
            fetchData();
        }
    });
    window.addEventListener('beforeunload', () => eventsSource.close());

    setInterval(fetchData, 5 * 60 * 1000);
    setInterval(() => {
        if (state.serverUpdating && !state.isLoading) fetchData();
    }, 10 * 1000);
    setInterval(() => window.location.reload(), 12 * 60 * 60 * 1000);

    fetchData();
}

init();
