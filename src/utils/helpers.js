const path = require('path');
const fs = require('fs').promises;
const { config, statuses } = require('../config');

/**
 * Форматирование даты в формат `YYYY-MM-DD`
 * @param {Date} date дата
 * @returns {string} дата в формате `YYYY-MM-DD`
 */
const formatDate = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;

/**
 * Получение абсолютного пути к файлу относительно корня проекта
 * @param {string} _path относительный путь к файлу (например, `./file`, `../static/index.html`)
 * @returns {string} абсолютный путь
 */
const dir = (_path) => path.resolve(__dirname, '..', '..', _path);

/**
 * Извлечение полей общежития из дополнительных полей сотрудника/студента
 * @param {Array} fields массив дополнительных полей
 * @returns {Object} готовый объект с полями общежития
 */
function extractStudentHostelFields(fields) {
    if (!fields) {
        return {};
    }

    return fields.reduce((hostelFieldsAcc, value) => {
        // (value.name === 'Общежитие')
        if (value.name === config.properties.hostel) {
            hostelFieldsAcc.hostel = value?.text || null;
        }
        // (value.name === '№ комнаты')
        if (value.name === config.properties.room) {
            hostelFieldsAcc.hostelRoom = value?.text || null;
        }

        return hostelFieldsAcc;
    }, {});
}

/**
 * Определение статуса студента по последнему событию
 * @param {Array} zoneEnter массив зон входа
 * @param {Array} zoneExit массив зон выхода
 * @param {Object} lastEvent последнее событие
 * @returns {string} статус online|offline|unknown
 */
function determineStudentStatus(zoneEnter, zoneExit, lastEvent) {
    const lastZone = lastEvent.to;

    if (zoneEnter.some(zone => zone === lastZone)) {
        return statuses.online;
    }

    if (zoneExit.some(zone => zone === lastZone)) {
        return statuses.offline;
    }

    return statuses.unknown;
}

// Допуск на расхождение часов PERCo/сервера: события позже now + допуск отбрасываются,
// иначе одна «отравленная» запись заблокировала бы настоящие события как «старше сохранённого».
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

/**
 * Единый парсер времени события PERCo (`YYYY-MM-DD HH:MM:SS`) в мс или NaN.
 * @param {string} timeLabel время события
 * @returns {number} миллисекунды или NaN для невалидного значения
 */
function parseEventTime(timeLabel) {
    if (typeof timeLabel !== 'string' || !timeLabel.trim()) return NaN;
    return Date.parse(timeLabel.trim().replace(' ', 'T'));
}

/**
 * Сравнение времени событий PERCo: true, если next конечен и новее prev
 * (непарсящееся prev считается пустым и проигрывает любому валидному next).
 * @param {string} nextTimeLabel время нового события
 * @param {string} prevTimeLabel время сохранённого события
 * @returns {boolean}
 */
function isNewerEvent(nextTimeLabel, prevTimeLabel) {
    const next = parseEventTime(nextTimeLabel);
    if (!Number.isFinite(next)) return false;
    const prev = parseEventTime(prevTimeLabel);
    return !Number.isFinite(prev) || next > prev;
}

/**
 * Свежесть события: время парсится, не из будущего сверх допуска и не старше daysToCheck дней.
 * @param {string} timeLabel время события PERCo
 * @param {number} daysToCheck окно свежести в днях
 * @param {number} nowMs текущее время в мс
 * @param {number} futureToleranceMs допуск на расхождение часов в мс
 * @returns {boolean} true, если событие валидно, не из будущего и не старше окна
 */
function isFreshEvent(timeLabel, daysToCheck, nowMs = Date.now(), futureToleranceMs = FUTURE_TOLERANCE_MS) {
    const time = parseEventTime(timeLabel);
    return Number.isFinite(time)
        && time <= nowMs + futureToleranceMs
        && nowMs - time <= daysToCheck * 24 * 60 * 60 * 1000;
}

/**
 * Проход через турникет общежития: хотя бы одна сторона события — зона общежития.
 * @param {Array} zoneEnter массив зон общежитий
 * @param {Object} event событие { from, to }
 * @returns {boolean}
 */
function isDormEvent(zoneEnter, event) {
    return !!event && (zoneEnter.includes(event.from) || zoneEnter.includes(event.to));
}

/**
 * Статус по последнему событию с учётом свежести: проходы не через общежитие
 * (например, турникет Техникума) и события старше daysToCheck дней не говорят,
 * в общежитии ли студент, — это unknown (🟡).
 * @param {Array} zoneEnter массив зон входа (общежития)
 * @param {Array} zoneExit массив зон выхода
 * @param {Object} lastEvent последнее событие
 * @param {number} daysToCheck окно свежести в днях
 * @param {number} nowMs текущее время в мс
 * @returns {string} статус online|offline|unknown
 */
function determineFreshStudentStatus(zoneEnter, zoneExit, lastEvent, daysToCheck, nowMs = Date.now()) {
    if (!isDormEvent(zoneEnter, lastEvent)) {
        return statuses.unknown;
    }
    if (!isFreshEvent(lastEvent.time, daysToCheck, nowMs)) {
        return statuses.unknown;
    }
    return determineStudentStatus(zoneEnter, zoneExit, lastEvent);
}

/**
 * Структурирование списка студентов по этажам и комнатам
 * @param {Array} studentsList массив объектов студентов
 * @returns {Object} структурированные данные по этажам и комнатам
 */
function structureStudentsByFloorAndRooms(studentsList) {
    if (!studentsList) {
        return {};
    }

    const structuredData = studentsList.reduce((acc, student) => {
        // Пропускаем студентов без указанной комнаты
        if (!student.hostelRoom) {
            return acc;
        }

        const floor = student.hostelRoom.charAt(0);
        const room = student.hostelRoom;

        // Инициализация структуры
        if (!acc[floor]) acc[floor] = {};
        if (!acc[floor][room]) acc[floor][room] = [];

        acc[floor][room].push(student);
        return acc;
    }, {});

    return structuredData;
}

/**
 * Обновление токена авторизации в файле `.env`
 * @param {string} newToken новый токен авторизации
 * @returns {Promise<void>}
 */
async function updateEnvToken(newToken) {
    const ENV_PATH = dir('.env');

    try {
        const envContent = (await fs.readFile(ENV_PATH, 'utf-8')).replace(/\r\n/g, '\n');
        const envParams = envContent.split('\n');

        let tokenExist = false;
        const index = envParams.findIndex(line => line.startsWith('PERCO_TOKEN=')); // Находим индекс строки с токеном

        const updatedEnvParams = [...envParams]; // Создаем копию массива

        if (index !== -1) { // Если строка с токеном найдена
            updatedEnvParams[index] = `PERCO_TOKEN=${newToken}`; // Обновляем токен
            tokenExist = true;
        }

        if (!tokenExist) {
            updatedEnvParams.push(`PERCO_TOKEN=${newToken}`);
        }

        await fs.writeFile(ENV_PATH, updatedEnvParams.join('\n'));

        console.warn('❗ Auth token updated in .env file');
    } catch (e) {
        console.error('❌ Error updating .env file:', e);
    }
}

module.exports = {
    FUTURE_TOLERANCE_MS,
    formatDate,
    dir,
    extractStudentHostelFields,
    parseEventTime,
    isNewerEvent,
    isFreshEvent,
    isDormEvent,
    determineFreshStudentStatus,
    structureStudentsByFloorAndRooms,
    updateEnvToken
}
