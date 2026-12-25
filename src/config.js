/**
 * Конфигурационный файл приложения
 * Содержит настройки подключения к PERCo-Web API и другие параметры
 */
const { env } = require('node:process');

const hostelMapping = {
    moroz: "Общежитие №1",
    gorko: "Общежитие №2"
};

const cooldownMinutes = Number(env.UPDATE_COOLDOWN_MINUTES);
const updateCooldownMs = (Number.isFinite(cooldownMinutes) && cooldownMinutes > 0)
    ? cooldownMinutes * 60 * 1000
    : 30 * 60 * 1000;

// Потолок задержки setInterval — 32-битный знаковый мс (~596 ч); больше -> переполнение таймера.
const SYNC_HOURS_CAP = 596;
/**
 * Разбирает часы плановой синхронизации из env: конечное число в (0; 596],
 * иначе значение по умолчанию.
 * @param {string|undefined} raw значение переменной окружения
 * @param {number} defaultHours значение по умолчанию в часах
 * @returns {number} часы синхронизации
 */
const parseSyncHours = (raw, defaultHours) => {
    const hours = Number(raw);
    return (Number.isFinite(hours) && hours > 0 && hours <= SYNC_HOURS_CAP) ? hours : defaultHours;
};
const rosterSyncHours = parseSyncHours(env.ROSTER_SYNC_HOURS, 6);
const eventsSyncHours = parseSyncHours(env.EVENTS_SYNC_HOURS, 2);

const config = {
    port: env.PORT || 3000,
    updateCooldownMs,
    rosterSyncMs: rosterSyncHours * 60 * 60 * 1000,
    eventsSyncMs: eventsSyncHours * 60 * 60 * 1000,
    perco: {
        url: env.PERCO_URL,
        login: env.PERCO_LOGIN,
        password: env.PERCO_PASSWORD,
        token: env.PERCO_TOKEN,
    },
    properties: {
        hostelMapping, // поле additional_fields «Общежитие»
        zones: { // зоны турникетов и карта считывателей
            // Зоны общежитий для отчёта о проходах (параметр rooms): только проходы
            // через считыватели общежитий, без «Техникум» (2) и «Неконтролируемая» (1).
            ids: "3, 4",
            enter: Object.values(hostelMapping),
            exit: ["Неконтролируемая территория", "Техникум"],
            // PERCo eventAction шлёт статическую пару (in_id, out_id) контроллера,
            // поэтому направление задаёт только пара device_id:resource_number (r1 = out->in, r2 = in->out).
            readers: {
                '9:1': { from: "Общежитие №1", to: "Неконтролируемая территория" },
                '9:2': { from: "Неконтролируемая территория", to: "Общежитие №1" },
                '11:1': { from: "Неконтролируемая территория", to: "Общежитие №2" },
                '11:2': { from: "Общежитие №2", to: "Неконтролируемая территория" }
            }
        },
        divisions_id: { // подразделение PERCo
            students: 5
        },
        hostel: 'Общежитие', // поле additional_fields
        room: '№ комнаты', // поле additional_fields
    }
};

const statuses = {
    online: 'online',
    offline: 'offline',
    unknown: 'unknown'
}

if (
    !config.perco.url ||
    !config.perco.login ||
    !config.perco.password
) {
    throw new Error('❌ | Missing PERCo credentials in .env file');
}

module.exports = { config, statuses };
