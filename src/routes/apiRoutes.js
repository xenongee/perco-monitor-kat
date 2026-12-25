/**
 * Роуты для API приложения
 * Обрабатывают запросы к API для получения и обновления данных о студентах
 */
const express = require('express');
const apiController = require('../controllers/apiController');

// Создание роутера для API этого приложения
const apiRouter = express.Router();

// Редирект на главную страницу при обращении к корневому маршруту API
apiRouter.get('/', (_, res) => {
    res.redirect('/');
});

// Получение списка студентов через контроллер API этого приложения
apiRouter.get('/students', (req, res) => {
    apiController.getStudentsByHostel(req, res);
});

// Принудительное обновление данных о студентах через контроллер API этого приложения
apiRouter.post('/students/update', async (_, res) => {
    apiController.forceUpdate(_, res);
});

// Priyom push-sobytiy prohodov PERCo (faza 3): telo — application/x-www-form-urlencoded
// s syrym JSON vnutri, poetomu na marshrute podklyuchen otdelnyy tekstsyy parser
// (globalnyy express.json() takoe telo ne razaberet). Bystryy 200 — v kontrolere.
apiRouter.post('/event', express.text({ type: 'application/x-www-form-urlencoded' }), apiController.handleEvent);

// SSE-поток уведомлений (задача 005): pod /api, chtoby ne ukhodil v pagesRoutes /:hostel.
apiRouter.get('/events/stream', apiController.eventsStream);

// Экспорт роутера для использования в основном приложении
module.exports = apiRouter;
