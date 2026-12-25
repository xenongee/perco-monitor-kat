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
apiRouter.get('/students', apiController.getStudentsByHostel);

// Принудительное обновление данных о студентах через контроллер API этого приложения
apiRouter.post('/students/update', apiController.forceUpdate);

// Приём push-событий проходов PERCo: тело — application/x-www-form-urlencoded
// с сырым JSON внутри, поэтому на маршруте подключён отдельный текстовый парсер
// (глобальный express.json() такое тело не разберёт). Быстрый 200 — в контроллере.
apiRouter.post('/event', express.text({ type: 'application/x-www-form-urlencoded' }), apiController.handleEvent);

// SSE-поток уведомлений: под /api, чтобы не уходил в pagesRoutes /:hostel.
apiRouter.get('/events/stream', apiController.eventsStream);

// Экспорт роутера для использования в основном приложении
module.exports = apiRouter;
