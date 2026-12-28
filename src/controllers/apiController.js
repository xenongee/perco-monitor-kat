const percoService = require('../services/percoService');
const helper = require('../utils/helpers');
const { config, statuses } = require('../config');

/**
 * Получение списка студентов по общежитию (только чтение, обновление не запускает)
 * @param {Object} req объект запроса Express
 * @param {Object} res объект ответа Express
 */
async function getStudentsByHostel(req, res) {
    try {
        const hostelName = config.properties.hostelMapping[req.query.hostel];

        if (!hostelName) {
            return res.status(400).send({ message: 'Unknown hostel.' });
        }

        const studentData = percoService.getStudents(hostelName);
        const counts = { total: 0, online: 0, offline: 0, unknown: 0 };
        for (const student of studentData) {
            counts.total += 1;
            if (student.currentStatus === statuses.online) counts.online += 1;
            else if (student.currentStatus === statuses.offline) counts.offline += 1;
            else counts.unknown += 1;
        }

        const updateKind = percoService.activeUpdateKind;
        const responsePayload = {
            meta: {
                lastUpdate: percoService.lastSuccessfulUpdate,
                hostel: hostelName,
                isUpdating: Boolean(updateKind),
                updateKind,
                counts
            },
            data: helper.structureStudentsByFloorAndRooms(studentData),
            recentEvents: percoService.getRecentEvents(hostelName)
        };

        res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
        res.set('Pragma', 'no-cache');
        res.set('Expires', '0');

        res.json(responsePayload);
    } catch (e) {
        console.error(e);

        if (!res.headersSent) {
            res.status(e.status || 500).send({
                message: e.message || 'Unknown error occurred.',
                stack: e.stack || 'No stack trace available.'
            });
        }
    }
}

/**
 * Запуск принудительного обновления данных о студентах в фоне
 * @param {Object} _ объект запроса Express (не используется)
 * @param {Object} res объект ответа Express
 */
function forceUpdate(_, res) {
    const attempt = percoService.startManualUpdate();

    if (attempt.status === 'busy') {
        return res.status(409).json({
            message: 'Идёт обновление данных — повторите позже.'
        });
    }

    if (attempt.status === 'cooldown') {
        res.set('Retry-After', String(attempt.retryAfterSec));
        return res.status(429).json({
            message: 'Manual update is on cooldown.',
            retryAfterSec: attempt.retryAfterSec
        });
    }

    res.status(202).json({ message: 'Update started in background.' });
}

/**
 * Обработка входящего push-события PERCo (POST /api/event).
 * Быстрый 200 до тяжёлых операций: тело парсится синхронно,
 * применение события идёт фоном. Ошибки парсинга — 400, лог без ПДн.
 * @param {Object} req объект запроса Express
 * @param {Object} res объект ответа Express
 */
function handleEvent(req, res) {
    let payload;

    try {
        // Тело PERCo — application/x-www-form-urlencoded с сырым JSON внутри;
        // маршрутный express.text() отдаёт его как строку (см. apiRoutes.js).
        if (typeof req.body !== 'string') {
            throw new Error('Event body is not a raw JSON string');
        }
        payload = JSON.parse(req.body);
    } catch {
        return res.status(400).json({ message: 'Malformed event body.' });
    }

    res.status(200).json({ message: 'Event accepted.' });

    percoService.applyExternalEvent(payload).catch((e) => {
        console.error('❌ Event handling failed:', e.message);
    });
}

/**
 * SSE-поток /api/events/stream: сигнал «обновитесь» после записи данных.
 * Данные студентов не транслируются; клиент чистится по close (в addSseClient).
 * @param {Object} req объект запроса Express
 * @param {Object} res объект ответа Express
 */
function eventsStream(req, res) {
    percoService.addSseClient(res);
}

// Экспортируем функции контроллера API
module.exports = { getStudentsByHostel, forceUpdate, handleEvent, eventsStream };
