const { config, statuses } = require('../config');
const helper = require('../utils/helpers');
const dbService = require('./dbService');

// Допуск на расхождение часов PERCo/сервера: события позже now + допуск отбрасываются,
// иначе одна «отравленная» запись заблокировала бы настоящие события как «старше сохранённого».
const FUTURE_TOLERANCE_MS = 5 * 60 * 1000;

class PercoService {
    /**
     * Класс для работы с API PERCo-Web
     * Отвечает за получение данных о студентах, их статусах и событиях прохода
     */
    constructor () {
        this.apiUrl = config.perco.url;
        this.login = config.perco.login;
        this.password = config.perco.password;
        this.token = config.perco.token;
        this.zones = config.properties.zones;
        this.divisions_id = config.properties.divisions_id;

        this.studentsData = new Map();
        this.isUpdating = false;
        this.lastManualUpdateStart = 0;
        this.lastSuccessfulUpdate = null;
        this.daysToCheck = 14;

        // Общая очередь записи кэша: все вызовы dbService.write() сериализованы,
        // снимок берётся в момент выполнения шага очереди (фаза 3 спеки, задача 001).
        this._writeQueue = Promise.resolve();
        // id уже применённых событий прохода — дедупликация в памяти процесса.
        this._seenEventIds = new Set();
        // Плановые триггеры, отложенные коalesce'ом при занятом локе: 'roster' | 'events'.
        this._pendingScheduled = new Set();
        // Single-flight перевыпуск токена: общий промис на весь сбой 401 (задача 004).
        this._tokenRefreshPromise = null;
        // Реестр SSE-клиентов (GET /api/events/stream): сигналы «обновитесь», без данных (задача 005).
        this._sseClients = new Set();

        this.init();
    }

    /**
     * Инициализация данных из файла и запуск фонового обновления
     * Загружает предыдущие данные о студентах из файла и запускает процесс обновления
     */
    async init() {
        this.studentsData = await dbService.read();
        console.log(`✅ Previous students data loaded from file. Total students: ${this.studentsData.size}`);

        // const DIVISION = await this._fetch('GET', '/api/divisions/list');
        // console.log(DIVISION);

        const fileStat = await dbService.getStat().catch(() => null);

        if (fileStat) {
            this.lastSuccessfulUpdate = fileStat.mtime;
        }

        // Старт: полный цикл (ростер + события) под общим локом.
        this._runFullUpdate();

        // Плановые триггеры: ростер каждые ROSTER_SYNC_HOURS, события каждые EVENTS_SYNC_HOURS;
        // при занятом локе — коalesce (один отложенный запуск), а не пропуск до следующего периода.
        setInterval(() => this._triggerScheduled('roster'), config.rosterSyncMs);
        setInterval(() => this._triggerScheduled('events'), config.eventsSyncMs);
    }

    /**
     * Возвращает время последнего успешного обновления данных
     * @returns {Date} Время обновления данных или null, если обновление еще не происходило
     */
    getLastUpdateTime() {
        return this.lastSuccessfulUpdate;
    }

    /**
     * Отправка запросов к API PERCo-Web
     * @param {string} method - HTTP метод (GET, POST, PUT, DELETE)
     * @param {string} apiPath - Путь к API endpoint
     * @param {Object} queryParams - Параметры запроса
     * @param {Object} headers - Заголовки запроса
     * @param {Object} body - Тело запроса
     * @returns {Promise<Object>} Ответ от API в формате JSON
     * @throws {Error} Ошибка при выполнении запроса
     */
    async _fetch(
        method = 'GET',
        apiPath,
        queryParams = {},
        headers = { 'Authorization': `Bearer ${this.token}` },
        body = null,
        _isRetry = false
    ) {
        const url = new URL(this.apiUrl);
        // PERCO_URL может быть без префикса, с префиксом (например /proxy)
        // или с готовым суффиксом /api — во всех случаях итоговый путь один.
        const basePath = url.pathname.replace(/\/(?:api)?\/?$/, '');
        url.pathname = `${basePath}${apiPath}`;
        headers = {
            'Content-Type': 'application/json',
            ...headers,
        }

        // Токен, использованный для этого запроса: по его смене отличаем
        // «401 после чужого refresh» (повтор без нового перевыпуска) от своего 401.
        const usedToken = this.token;

        // Добавляем параметры запроса
        for (const key in queryParams) { url.searchParams.set(key, queryParams[key]); }

        const response = await fetch(url.href, {
            method: method,
            headers: headers,
            body: method !== 'GET' && method !== 'HEAD' ? JSON.stringify(body) : null, // Добавляем тело запроса только для методов, которые его поддерживают
        }).catch((error) => {
            throw new Error(`❌ Fetching '${apiPath}' failed: ${error.message}`);
        });

        if (!response.ok) {
            const responseText = await response.text();
            let responseBody = {};

            try {
                responseBody = JSON.parse(responseText);
            } catch (e) {
                responseBody = { raw: responseText }
            }

            const error = new Error(`❌ Fetching '${apiPath}' failed: ${response.status} ${response.statusText}`);

            error.status = response.status;
            error.statusText = response.statusText;
            error.responseBody = responseBody;

            if (response.status === 401) {
                error.isAuthError = true;
                console.log("❌ PERCo-Web auth error");

                // Single-flight (задача 004): повтор после 401 — только для не-auth-путей
                // и только один раз (_isRetry), иначе зацикливаемся на протухшем токене.
                if (apiPath !== '/api/system/auth' && !_isRetry) {
                    // Токен уже сменился параллельным refresh — повторяем с текущим, без нового перевыпуска.
                    if (this.token !== usedToken) {
                        console.log(`↻ Retrying '${apiPath}' with current token`);
                        return this._fetch(method, apiPath, queryParams, { 'Authorization': `Bearer ${this.token}` }, body, true);
                    }

                    // Ждём/запускаем общий refresh: один POST /api/system/auth на весь сбой.
                    try {
                        await this._refreshTokenSingleFlight();
                    } catch (refreshError) {
                        throw error; // первичная 401-ошибка важнее ошибки перевыпуска
                    }
                    console.log(`↻ Retrying '${apiPath}' after token refresh`);
                    return this._fetch(method, apiPath, queryParams, { 'Authorization': `Bearer ${this.token}` }, body, true);
                }
            }

            throw error;
        }

        // console.log(`💬 Fetched '${apiPath}'`);

        return response.json();
    }

    /**
     * Проверка состояния сервера PERCo-Web и актуальности токена
     * 401 уже обработан внутри _fetch (single-flight refresh + один повтор),
     * поэтому второй _getNewToken() здесь не делается — иначе двойной refresh
     * и ложный ERROR 401 после успешного перевыпуска.
     */
    async _checkServerStateAndToken() {
        try {
            const percoStateResponse = await this._fetch('GET', '/api/sysserver/getServerState');
            percoStateResponse;
            // if (percoStateResponse.color === 1 && percoStateResponse.state === "SYSTEM_SERVER_WORKS") {
                // console.log("✅ PERCo-Web server state - OK");
            // }
        } catch (e) {
            console.error('❌ PERCo-Web server state - ERROR', e.message);
        }
    }

    /**
     * Single-flight перевыпуск токена: все параллельные 401 ждут один общий промис —
     * один POST /api/system/auth на весь сбой (защита от bruteDetected: true).
     * После завершения промис сбрасывается: следующий сбой запускает новый перевыпуск.
     * @returns {Promise<void>}
     */
    _refreshTokenSingleFlight() {
        if (!this._tokenRefreshPromise) {
            this._tokenRefreshPromise = this._getNewToken().finally(() => {
                this._tokenRefreshPromise = null;
            });
        }
        return this._tokenRefreshPromise;
    }

    /**
     * Получение токена авторизации в PERCo-Web
     * Выполняет аутентификацию и получает новый токен для работы с API
     */
    async _getNewToken() {
        const percoTokenResponse = await this._fetch(
            'POST',
            '/api/system/auth',
            {},
            {},
            { 'login': this.login, 'password': this.password }
        );

        this.token = percoTokenResponse.token; // Обновляем токен в экземпляре класса
        console.warn('❗ New Auth token created');

        await helper.updateEnvToken(this.token); // Обновляем токен в файле .env
    }

    /**
     * Получение информации о всех студентах
     * Запрашивает список всех студентов и получает дополнительную информацию о каждом
     * @returns {Promise<Array>} Массив объектов с информацией о студентах
     */
    async _getAllStudentsInfo() {
        const studentsListResponse = await this._fetch(
            'GET',
            '/api/users/staff/fullList',
            {
                division: this.divisions_id.students,
                status: 'active'
            }
        );

        // console.debug(studentsListResponse.filter(stud => stud.id === 326));

        // Базовый список студентов
        const studentsListRawData = studentsListResponse.map(row => ({
            id: row.id,
            // name: row.name,
            name: [row.last_name, row.first_name, row.middle_name].filter(Boolean).join(' '),
            division: [row.division_id, row.division_name]
        }));

        // Пакетное получение дополнительных сведений о каждом студенте
        const BATCH_SIZE = 256;
        let studentsListData = [];
        const failedCards = [];

        for (let i = 0; i < studentsListRawData.length; i += BATCH_SIZE) {
            const batch = studentsListRawData.slice(i, i + BATCH_SIZE);
            const batchData = await Promise.all(batch.map(async (element) => {
                try {
                    const studentDataResponse = await this._fetch('GET', `/api/users/staff/${element.id}`);

                    // For Debug:
                    // if (studentDataResponse.id === 'student id') {
                    //     console.log(studentDataResponse);
                    //     console.log(studentDataResponse.additional_fields.text);
                    // };

                    // Неожиданная форма карточки (нет additional_fields.text) — это ошибка, а не «нет общежития»:
                    // иначе студент молча выпал бы из ростера и был бы удалён из кэша/файла.
                    if (!studentDataResponse.additional_fields || !Array.isArray(studentDataResponse.additional_fields.text)) {
                        throw new Error('Missing additional_fields.text in staff card');
                    }

                    const studentHostelFields = helper.extractStudentHostelFields(studentDataResponse.additional_fields.text);

                    // Если у студента нет общежития и комнаты - пропускаем (это нормальный случай, не ошибка)
                    if (!studentHostelFields.hostel || !studentHostelFields.hostelRoom) {
                        return null;
                    }

                    return {
                        ...element,
                        ...studentHostelFields
                    };
                } catch (e) {
                    console.error(`❌ Failed to fetch data for student ID ${element.id}:`, e.message);
                    failedCards.push(element.id);
                    return null;
                }
            }));

            // Добавляем результаты успешной обработки пачки в общий список
            studentsListData.push(...batchData);
        }

        // Любая ошибка карточки (сеть, 500, 401) должна прервать цикл до merge,
        // иначе отсутствующие в усечённом списке студенты будут удалены из кэша и файла.
        if (failedCards.length > 0) {
            throw new Error(`❌ Failed to fetch cards for ${failedCards.length} student(s); roster left unchanged`);
        }

        // Убираем null значения (студенты без общежития/комнаты — нормальный случай)
        studentsListData = studentsListData.filter(Boolean);

        console.log(`  🔸 Total students in all hostels: ${studentsListData.length}`);

        return studentsListData;
    }

    /**
     * Получает все события прохода за окно daysToCheck и находит последнее для каждого
     * пользователя. Пагинация `/api/accessReports/events` по `page`: окно dateBegin/dateEnd
     * заморожено на все страницы, ориентир окончания — `records` (общее число записей;
     * `total` — не общее число) или пустая страница. Самое свежее событие побеждает при любом
     * порядке страниц (сравнение времени), поэтому «desc»-страницы не затирают более свежие.
     * @returns {Map<number, object>} - Map, где ключ - user_id, значение - объект последнего события.
     */
    async _processLastEvents() {
        const rowsPerPage = 1000;
        const endDate = new Date();
        const startDate = new Date();
        startDate.setDate(endDate.getDate() - this.daysToCheck);

        // Окно замораживается на все страницы пагинации.
        const dateBegin = helper.formatDate(startDate);
        const dateEnd = helper.formatDate(endDate);

        console.log(`  🔸 Date start: ${dateBegin}`);
        console.log(`  🔸 Date end: ${dateEnd}`);
        console.log(`  🔸 Events pagination: rows per page = ${rowsPerPage}`);

        const lastEvents = new Map();
        let page = 1;
        let records = null;
        let processedRows = 0;

        while (true) {
            const eventsResponse = await this._fetch(
                'GET',
                '/api/accessReports/events',
                {
                    dateBegin,
                    dateEnd,
                    sidx: "time_label",
                    sord: "desc",
                    division: this.divisions_id.students,
                    rooms: config.properties.zones.ids,
                    rows: rowsPerPage,
                    page,
                }
            );

            const rows = (eventsResponse && eventsResponse.rows) || [];
            if (rows.length === 0) break; // пустая страница — конец выборки

            for (const event of rows) {
                const prev = lastEvents.get(event.user_id);
                if (!prev || new Date(event.time_label) > new Date(prev.time_label)) {
                    lastEvents.set(event.user_id, event);
                }
            }
            processedRows += rows.length;

            if (records === null && typeof eventsResponse.records === 'number') {
                records = eventsResponse.records;
            }
            if (records !== null && processedRows >= records) break;

            page += 1;
        }

        console.log(`  🔸 Processed ${processedRows} events rows (${page} page(s)), found last events for ${lastEvents.size} unique users.`);
        return lastEvents;
    }

    /**
     * Ставит запись кэша в общую очередь промисов.
     * Все вызовы dbService.write() в сервисе идут только через неё: параллельные
     * писатели (фоновый цикл и обработчик событий) не смешивают снимки файла.
     * Формат самой записи ({} -> дамп) в dbService не меняется.
     * Резолвится признаком успеха: очередь никогда не реджектит (следующий писатель
     * не ломается), но вызывающий двигает таймер/SSE-сигнал только при успехе записи.
     * @returns {Promise<boolean>} true — кэш записан, false — запись упала
     */
    _queueWrite() {
        const result = this._writeQueue
            .then(() => dbService.write(this.studentsData))
            .then(() => true, (e) => {
                console.error('❌ Cache write failed:', e.message);
                return false;
            });
        this._writeQueue = result;
        return result;
    }

    /**
     * Атомарная попытка ручного запуска обновления с паузой.
     * @returns {{status: 'started'|'busy'|'cooldown', retryAfterSec?: number}}
     */
    startManualUpdate() {
        if (this.isUpdating) {
            return { status: 'busy' };
        }

        const now = Date.now();
        const cooldownEnd = this.lastManualUpdateStart + config.updateCooldownMs;
        if (this.lastManualUpdateStart && now < cooldownEnd) {
            return { status: 'cooldown', retryAfterSec: Math.ceil((cooldownEnd - now) / 1000) };
        }

        this.lastManualUpdateStart = now;
        this._runFullUpdate();
        return { status: 'started' };
    }

    /**
     * Выполняет работу под общим локом занятости; после освобождения — отложенные
     * коalesce-запуски плановых триггеров.
     * @param {Function} fn - асинхронная работа (уже внутри лока)
     */
    async _withLock(fn) {
        this.isUpdating = true;
        try {
            await fn();
        } finally {
            this._releaseLock();
        }
    }

    /**
     * Освобождает общий лок занятости и запускает отложенные коalesce-триггеры.
     */
    _releaseLock() {
        this.isUpdating = false;
        this._flushCoalesced();
    }

    /**
     * Снимок ссылок на lastEvent до правок цикла: push-событие, применённое из /api/event
     * во время цикла, заменяет объект — по смене ссылки блок выставления unknown
     * пропускает такого студента и не гасит его свежий статус (фикс волны 1).
     * @returns {Map<number, object>}
     */
    _snapshotLastEventRefs() {
        const refs = new Map();
        for (const [id, entry] of this.studentsData.entries()) {
            refs.set(id, entry.lastEvent);
        }
        return refs;
    }

    /**
     * Плановый триггер по таймеру ('roster' | 'events'): при занятом локе — коalesce
     * (один отложенный запуск после освобождения лока), а не пропуск до следующего периода.
     * @param {'roster'|'events'} kind
     */
    _triggerScheduled(kind) {
        if (this.isUpdating) {
            this._pendingScheduled.add(kind);
            console.log(`⏳ ${kind} sync deferred: lock busy (coalesce)`);
            return;
        }

        if (kind === 'roster') {
            this.syncRoster();
        } else {
            this.reconcileEvents();
        }
    }

    /**
     * Запускает отложенные коalesce-триггеры после освобождения лока. Если лок снова
     * занят, триггер откладывается ещё раз (не теряется).
     */
    _flushCoalesced() {
        if (this._pendingScheduled.size === 0) return;

        const kinds = Array.from(this._pendingScheduled);
        this._pendingScheduled.clear();

        for (const kind of kinds) {
            if (this.isUpdating) {
                this._pendingScheduled.add(kind);
                continue;
            }
            if (kind === 'roster') {
                this.syncRoster();
            } else {
                this.reconcileEvents();
            }
        }
    }

    /**
     * Полный цикл: проверка состояния + ростер + сверка событий последовательно
     * под общим локом (старт и ручной POST). Файл пишется и lastSuccessfulUpdate
     * двигается только в _reconcileEventsWork после успеха.
     */
    async _runFullUpdate() {
        console.log('⏳ Starting full update (roster + events)...');

        try {
            await this._withLock(async () => {
                // Снимок до всех await цикла: push-события во время ростера тоже защищены.
                const lastEventRefs = this._snapshotLastEventRefs();
                await this._checkServerStateAndToken();
                await this._syncRosterWork();
                await this._reconcileEventsWork(lastEventRefs);
            });
        } catch (e) {
            console.error('❌ An error occurred during full data update:', e);
        }
    }

    /**
     * Плановая синхронизация ростера (каждые ROSTER_SYNC_HOURS): состав и комнаты.
     * Статусы выживших не сбрасывает, новичкам ставит unknown; файл не пишет —
     * запись только в полном цикле с reconcile (иначе монитор на до 2 ч показал бы всех 🟡).
     */
    async syncRoster() {
        if (this.isUpdating) {
            console.log('⚠️ Roster sync skipped: update already in progress');
            return;
        }

        console.log('⏳ Roster sync started...');
        try {
            await this._withLock(() => this._syncRosterWork());
            console.log('✅ Roster sync finished (roster in memory, no file write).');
        } catch (e) {
            console.error('❌ Roster sync failed:', e);
        }
    }

    /**
     * Плановая сверка событий прохода (каждые EVENTS_SYNC_HOURS): статусы по последним
     * событиям за daysToCheck, остальным — unknown; запись файла и lastSuccessfulUpdate.
     */
    async reconcileEvents() {
        if (this.isUpdating) {
            console.log('⚠️ Events reconcile skipped: update already in progress');
            return;
        }

        console.log('⏳ Events reconcile started...');
        try {
            await this._withLock(async () => {
                const lastEventRefs = this._snapshotLastEventRefs();
                await this._reconcileEventsWork(lastEventRefs);
            });
            console.log('✅ Events reconcile finished.');
        } catch (e) {
            console.error('❌ Events reconcile failed:', e);
        }
    }

    /**
     * Ростер: полный список + карточки (пачками по 256). Merge в studentsData:
     * статус/lastEvent выживших не трогаются, новичкам — явный unknown и null-событие
     * (контракт GET /api/students: currentStatus всегда online|offline|unknown).
     * Ошибка любой карточки прерывает цикл до merge — ростер не усекается.
     */
    async _syncRosterWork() {
        const allStudentsInfo = await this._getAllStudentsInfo();

        // IDs студентов из кэша; из множества удаляем найденных в ростере.
        const existingStudentsIDs = new Set(this.studentsData.keys());
        const freshIds = [];

        allStudentsInfo.forEach(student => {
            const existEntry = this.studentsData.get(student.id) || {};
            const isNew = !this.studentsData.has(student.id);

            this.studentsData.set(student.id, {
                ...existEntry,
                id: student.id,
                name: student.name,
                hostel: student.hostel,
                hostelRoom: student.hostelRoom,
            });

            if (isNew) freshIds.push(student.id);
            existingStudentsIDs.delete(student.id);
        });

        // Удаляем студентов, которых больше нет в ростере (отчислены, переведены).
        existingStudentsIDs.forEach(studentID => this.studentsData.delete(studentID));

        // Новичкам — явный unknown (статусы выживших не сбрасываем).
        for (const id of freshIds) {
            const entry = this.studentsData.get(id);
            entry.currentStatus = statuses.unknown;
            entry.lastEvent = null;
        }

        console.log(`  🔸 Roster synced: ${this.studentsData.size} students (${freshIds.length} new).`);
    }

    /**
     * Сверка событий: последние события за daysToCheck (пагинация), статусы по
     * zones.enter/exit; студентам без события — явный unknown (но не гасим свежий
     * push-статус, применённый во время цикла). Запись файла и lastSuccessfulUpdate.
     * @param {Map<number, object>} lastEventRefs - снимок ссылок lastEvent до старта цикла
     */
    async _reconcileEventsWork(lastEventRefs) {
        const lastEvents = await this._processLastEvents();

        // Применяем последние события; свежий снимок из /api/event не затираем старым.
        for (const [id, event] of lastEvents.entries()) {
            const studentEntry = this.studentsData.get(id);
            if (studentEntry) {
                const storedTime = studentEntry.lastEvent && studentEntry.lastEvent.time;
                if (storedTime && new Date(event.time_label) <= new Date(storedTime)) {
                    continue;
                }

                studentEntry.lastEvent = {
                    time: event.time_label,
                    from: event.zone_exit,
                    to: event.zone_enter,
                };

                studentEntry.currentStatus = helper.determineStudentStatus(this.zones.enter, this.zones.exit, studentEntry.lastEvent);
            }
        }

        // Студенты без события в выборке за daysToCheck явно получают unknown
        // (lastEvent при этом сохраняется прежний из кэша или остаётся null).
        for (const studentEntry of this.studentsData.values()) {
            if (!lastEvents.has(studentEntry.id)) {
                // Push-событие, применённое во время цикла, свежее выборки:
                // статус не гасим до следующего цикла, иначе запись кладёт
                // unknown поверх свежего статуса от прохода.
                if (studentEntry.lastEvent !== lastEventRefs.get(studentEntry.id)) {
                    continue;
                }
                studentEntry.currentStatus = statuses.unknown;
                if (studentEntry.lastEvent === undefined) {
                    studentEntry.lastEvent = null;
                }
            }
        }

        // Сохраняем обновленный кэш в файл через общую очередь записи.
        // Таймер и SSE-сигнал — только при успешной записи: иначе клиенты по SSE
        // мгновенно перечитали бы устаревший файл со свежим lastUpdate.
        const written = await this._queueWrite();
        if (written) {
            this.lastSuccessfulUpdate = new Date();
            // Сигнал открытым вкладкам после записи (иначе refetch под локом отдал бы старое).
            this.broadcastUpdate();
        }

        let unknownCount = 0;
        for (const student of this.studentsData.values()) {
            if (student.currentStatus === statuses.unknown) unknownCount++;
        }

        console.log(`✅ Update finished. -> 'unknown' status: ${unknownCount}/${this.studentsData.size} (~${Math.round(unknownCount / this.studentsData.size * 100)}%)`);

        console.log("");
    }

    /**
     * Применение входящего push-события прохода PERCo (контракт Фазы 2 спеки).
     * Валидация на каждой записи до изменения состояния; принятое событие
     * обновляет одного студента и пишет кэш через общую очередь записи.
     * lastSuccessfulUpdate не двигает (это не полный цикл обновления).
     * @param {Object} payload - разобранное JSON-тело события PERCo
     */
    async applyExternalEvent(payload) {
        // Прочие типы событий (131072, 5107, 5108, 31) — молча 200 без изменений.
        if (!payload || payload.event_type !== 17) return;

        const studentId = Number(payload.user_id);
        const student = Number.isFinite(studentId) ? this.studentsData.get(studentId) : undefined;
        if (!student) {
            console.log('⚠️ Event rejected: unknown user');
            return;
        }

        const eventTime = new Date(payload.time_label);
        if (isNaN(eventTime)) {
            console.log('⚠️ Event rejected: unparsable time');
            return;
        }

        if (eventTime.getTime() > Date.now() + FUTURE_TOLERANCE_MS) {
            console.log('⚠️ Event rejected: event in the future');
            return;
        }

        // Зона назначения — access_zone_id2 по карте zones.byId (не по номеру считывателя).
        const zoneName = this.zones.byId[payload.access_zone_id2];
        if (!zoneName) {
            console.log('⚠️ Event rejected: unknown zone');
            return;
        }

        // Старше уже сохранённого lastEvent — отбрасываем.
        // Край по спеке: если сохранённого lastEvent нет (или его время не парсится) — событие принимается.
        const storedDate = student.lastEvent && student.lastEvent.time ? new Date(student.lastEvent.time) : null;
        if (storedDate && !isNaN(storedDate) && eventTime <= storedDate) {
            console.log('⚠️ Event rejected: older than stored event');
            return;
        }

        if (payload.id != null) {
            if (this._seenEventIds.has(payload.id)) {
                console.log('⚠️ Event rejected: duplicate');
                return;
            }
            this._seenEventIds.add(payload.id);
        }

        student.lastEvent = {
            time: payload.time_label,
            from: this.zones.byId[payload.access_zone_id1] ?? null,
            to: zoneName,
        };
        student.currentStatus = helper.determineStudentStatus(this.zones.enter, this.zones.exit, student.lastEvent);

        // Общий лок занятости: если фоновое обновление не занято, держим лок на время
        // применения и записи, чтобы фоновый цикл не стартовал посреди записи.
        // Если фон занят — не ломаем его лок (иначе сняли бы флаг чужого цикла):
        // применение атомарно, запись — через общую очередь, свежесть сверяет пакетный цикл.
        const lockTaken = !this.isUpdating;
        if (lockTaken) this.isUpdating = true;
        try {
            const written = await this._queueWrite();
            // Сигнал открытым вкладкам только после успешной записи в файл: refetch под
            // локом getStudents берёт свежие данные из файла, а не из памяти под обновлением.
            if (written) this.broadcastUpdate();
        } finally {
            if (lockTaken) this._releaseLock();
        }

        console.log('⚡️ Pass event applied');
    }

    /**
     * SSE-клиент (GET /api/events/stream): заголовки потока, регистрация в реестре,
     * heartbeat-комментарий каждые 25 с, очистка реестра по close/ошибке.
     * @param {Object} res - ответ Express (поток text/event-stream)
     */
    addSseClient(res) {
        res.writeHead(200, {
            'Content-Type': 'text/event-stream',
            'Cache-Control': 'no-cache',
            'Connection': 'keep-alive',
        });
        res.flushHeaders();

        this._sseClients.add(res);

        let heartbeat = null;
        const cleanup = () => {
            if (heartbeat) clearInterval(heartbeat);
            this._sseClients.delete(res);
        };

        heartbeat = setInterval(() => {
            try {
                res.write(': ping\n\n');
            } catch (e) {
                cleanup(); // сокет мёртв — чистим реестр
            }
        }, 25 * 1000);

        res.on('close', cleanup);
        res.on('error', cleanup);
    }

    /**
     * Сигнал «обновитесь» всем открытым вкладкам. Транслируется только событие,
     * не данные студентов (ПДн в поток не попадают). Мёртвый сокет чистится из реестра.
     */
    broadcastUpdate() {
        for (const res of this._sseClients) {
            try {
                res.write('event: update\ndata: {}\n\n');
            } catch (e) {
                this._sseClients.delete(res);
            }
        }
    }

    /**
     * Возвращает список студентов для указанного общежития.
     * Данные берутся из актуального кэша в памяти.
     * @param {string} hostelName - Название общежития
     * @returns {Promise<Array<object>>}
     */
    async getStudents(hostelName) {
        let studentsDataArray = [];

        if (this.isUpdating) {
            console.log(`-> Update in progress for ${hostelName}, serving from DB cache...`);

            try {
                const cachedStudentsData = await dbService.read();
                studentsDataArray = Array.from(cachedStudentsData.values());

                if (studentsDataArray.length === 0 && this.studentsData.size > 0) {
                    console.log(`   📭 DB empty, using memory (${this.studentsData.size} students)`);
                    studentsDataArray = Array.from(this.studentsData.values());
                }
            } catch (e) {
                console.warn(`   ❌ DB read failed: ${e.message}, using memory`);
                studentsDataArray = Array.from(this.studentsData.values());
            }
        } else {
            studentsDataArray = Array.from(this.studentsData.values());
        }

        // Фильтрация по общежитию: поле «Общежитие» в PERCo содержит адрес в скобках
        // («Общежитие №1 (ул. ...)»), поэтому совпадение по префиксу, а не точное равенство.
        let formatedStudentData = studentsDataArray.filter(student => String(student.hostel || '').startsWith(hostelName));
        console.log(`🔹 Total students in ${hostelName} hostel: ${formatedStudentData.length}`);

        // For Debug:
        // require('fs').writeFileSync('studentsDataDebug.json', JSON.stringify([formatedStudentData.length, formatedStudentData], null, 2));

        return formatedStudentData;
    }
}

// Экспортируем экземпляр класса PercoService (это синглтон, т.е. один единственный экземпляр класса
// на весь проект, глобальная точка). Экспортируем не сам класс (чертеж), а уже готовый объект (дом)
module.exports = new PercoService();
