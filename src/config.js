/**
 * Конфигурационный файл приложения
 * Содержит настройки подключения к PERCo-Web API и другие параметры
 */
const { env } = require('node:process');

const hostelMapping = {
    obch1: "Общежитие №1",
    obch2: "Общежитие №2"
};

const cooldownMinutes = Number(env.UPDATE_COOLDOWN_MINUTES);
const updateCooldownMs = (Number.isFinite(cooldownMinutes) && cooldownMinutes > 0)
    ? cooldownMinutes * 60 * 1000
    : 30 * 60 * 1000;

// Потолок задержки setInterval — 32-битный знаковый мс (~596 ч); больше -> переполнение таймера.
const SYNC_HOURS_CAP = 596;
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
        hostelMapping, //additional_fields
        zones: { //zone
            ids: "1, 2",
            enter: Object.values(hostelMapping),
            exit: ["Неконтролируемая территория", "Техникум"],
            byId: {
                1: "Неконтролируемая территория",
                2: "Техникум",
                3: "Общежитие №1",
                4: "Общежитие №2"
            }
        },
        divisions_id: { //division
            students: 5,
            ochnoeOtdelenie: 10,
            obchezhitie2: 80
        },
        hostel: 'Общежитие', //additional_fields
        room: '№ комнаты', //additional_fields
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
