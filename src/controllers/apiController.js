const percoService = require('../services/percoService');
const helper = require('../utils/helpers');
const { config } = require('../config');

/**
 * Обновление и получение списка студентов по общежитию
 * @param {Object} req - объект запроса Express
 * @param {Object} res - объект ответа Express
 */
async function getStudentsByHostel(req, res) {
    try {
        const hostelName = config.properties.hostelMapping[req.query.hostel];

        if (!hostelName) {
            return res.status(400).send({ message: '❌ Unknown hostel.' });
        }

        const studentData = await percoService.getStudents(hostelName);
        const lastUpdate = percoService.getLastUpdateTime();
        const responsePayload = {
            meta: {
                lastUpdate: lastUpdate,
                hostel: hostelName
            },
            data: helper.structureStudentsByFloorAndRooms(studentData)
        };

        // const response = helper.structureStudentsByFloorAndRooms(studentList);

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
 * Функция для принудительного обновления данных о студентах
 * @param {*} _ просто пустой параметр, чтобы соответствовать сигнатуре функции
 * @param {*} res объект ответа Express
 */
async function forceUpdate(_, res) {
    const attempt = percoService.startManualUpdate();

    if (attempt.status === 'busy') {
        return res.status(409).json({ message: '⏳ Update already in progress.' });
    }

    if (attempt.status === 'cooldown') {
        res.set('Retry-After', String(attempt.retryAfterSec));
        return res.status(429).json({
            message: '⏸ Manual update is on cooldown.',
            retryAfterSec: attempt.retryAfterSec
        });
    }

    res.status(202).json({ message: '✅ Update started in background.' });
}

/**
 * Obrabotka vodyashchego push-sobytiya PERCo (POST /api/event).
 * Bystryy 200 do tyazhyolykh operatsiy: telo parses sinkhronno,
 * primenenie sobytiya idyot fonom. Oshibki parsknya — 400, log without PII.
 * @param {Object} req - Express request object
 * @param {Object} res - Express response object
 */
function handleEvent(req, res) {
    let payload;

    try {
        // Telo PERCo — application/x-www-form-urlencoded s syrym JSON vnutri;
        // marshrutnyy express.text() otdyot ego kak stroku (sm. apiRoutes.js).
        if (typeof req.body !== 'string') {
            throw new Error('Event body is not a raw JSON string');
        }
        payload = JSON.parse(req.body);
    } catch (e) {
        return res.status(400).json({ message: '❌ Malformed event body.' });
    }

    res.status(200).json({ message: '✅ Event accepted.' });

    percoService.applyExternalEvent(payload).catch((e) => {
        console.error('❌ Event handling failed:', e.message);
    });
}

/**
 * SSE-поток /api/events/stream (задача 005): сигнал «обновитесь» после записи данных.
 * Данные студентов не транслируются; клиент чистится по close (в addSseClient).
 * @param {Object} req - объект запроса Express
 * @param {Object} res - объект ответа Express
 */
function eventsStream(req, res) {
    percoService.addSseClient(res);
}

// Экспортируем функции контроллера API
module.exports = { getStudentsByHostel, forceUpdate, handleEvent, eventsStream };
