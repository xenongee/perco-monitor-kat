const { config, statuses } = require('../config');
const helper = require('../utils/helpers');
const dbService = require('./dbService');

const MAX_EVENT_PAGES = 50;
const RECONCILE_MIN_DAYS = 4;
const UNKNOWN_LOOKUP_START_DATE = '2024-01-01';
const UNKNOWN_LOOKUP_CONCURRENCY = 4;
const DIRTY_RETRY_DELAYS_MS = [5000, 15000, 30000, 60000];
const RECENT_EVENTS_LIMIT = 10;

/**
 * Класс для работы с API PERCo-Web
 * Отвечает за получение данных о студентах, их статусах и событиях прохода
 */
class PercoService {
    constructor () {
        this.apiUrl = config.perco.url;
        this.login = config.perco.login;
        this.password = config.perco.password;
        this.token = config.perco.token;
        this.zones = config.properties.zones;
        this.divisions_id = config.properties.divisions_id;

        this.studentsData = new Map();
        this.isUpdating = false;
        this._initDone = false;
        this.lastManualUpdateStart = 0;
        this._activeLockKind = null;
        this._lastReconcileAt = null;
        this.lastSuccessfulUpdate = null;
        this.daysToCheck = 14;

        // Единственный писатель кэша: версия снимка и флаг незаписанных изменений.
        this.changeSeq = 0;
        this.persistedVersion = 0;
        this.pendingPersist = false;
        this._cacheRecoveryPending = false;
        this._dirtyRetryTimer = null;
        this._dirtyBackoffIndex = 0;
        this._writePending = false;
        this._queuedWriteVersion = null;
        // Общая очередь записи кэша: все вызовы dbService.write() сериализованы,
        // снимок берётся в момент выполнения шага очереди.
        this._writeQueue = Promise.resolve();
        // Последние принятые push-события по общежитиям (только в памяти, на диск не пишутся).
        this._recentEvents = new Map();
        // Плановые триггеры, отложенные на время занятого лока: 'roster' | 'events'.
        this._pendingScheduled = new Set();
        // Single-flight перевыпуск токена: общий промис на весь сбой 401.
        this._tokenRefreshPromise = null;
        // Реестр SSE-клиентов (GET /api/events/stream): res -> cleanup() (без утечки heartbeat).
        this._sseClients = new Map();

        this.init().catch((e) => {
            console.error('❌ Init failed:', e.message);
        });
    }

    /**
     * Вид фонового обновления для клиента: 'full' | 'events' | 'roster' | null.
     * Push-событие больше не захватывает лок, поэтому отдельного скрытия не требуется.
     * @returns {'full'|'events'|'roster'|null}
     */
    get activeUpdateKind() {
        return this._activeLockKind;
    }

    /**
     * Инициализация данных из файла и запуск фонового обновления
     * Загружает предыдущие данные о студентах из файла и запускает процесс обновления
     */
    async init() {
        try {
            this.studentsData = await dbService.read();
        } catch (e) {
            // При битом кэше не логируем содержимое и не берём его mtime:
            // файл будет заменён только после успешного полного цикла.
            console.error(`❌ Failed to read students cache: ${e.code || 'UNKNOWN'}`);
            this._cacheRecoveryPending = true;
            this.pendingPersist = true;
            this.studentsData = new Map();
        }

        if (this._cacheRecoveryPending) {
            console.log('🛠️ Corrupted cache — starting full update without overwriting the file until it succeeds');
            this._runFullUpdate();
        } else {
            console.log(`✅ Previous students data loaded from file. Total students: ${this.studentsData.size}`);

            const fileStat = await dbService.getStat().catch(() => null);

            if (this.studentsData.size === 0) {
                // Файла нет (или он пуст) — истории статусов нет, только отчёт о проходах
                // даст начальные статусы; полный цикл сам создаст students.db.json.
                console.log('📭 No cached students — full update from pass report on startup');
                this._runFullUpdate();
            } else {
                // Мгновенно отдаём кэш с его mtime, пересчитываем статусы только в памяти
                // (не затираем сохранённый lastEvent и не двигаем lastSuccessfulUpdate до сверки),
                // а затем актуализируем события фоновым reconcileEvents().
                if (fileStat) {
                    this.lastSuccessfulUpdate = fileStat.mtime;
                }
                this._normalizeStatuses();
                console.log('🔁 Cache loaded — starting background events reconcile on startup');
                this.reconcileEvents();
            }
        }

        // Плановые триггеры: ростер каждые ROSTER_SYNC_HOURS, события каждые EVENTS_SYNC_HOURS;
        // при занятом локе тик откладывается (один отложенный запуск), а не пропускается до следующего периода.
        setInterval(() => this._triggerScheduled('roster'), config.rosterSyncMs);
        setInterval(() => this._triggerScheduled('events'), config.eventsSyncMs);
        this._initDone = true;
    }

    /**
     * Пересчитывает currentStatus в памяти по сохранённому lastEvent текущими
     * правилами (без записи на диск и без затирания lastEvent — историю обновит
     * фоновый reconcileEvents()).
     */
    _normalizeStatuses() {
        const now = Date.now();
        for (const student of this.studentsData.values()) {
            const next = helper.determineFreshStudentStatus(
                this.zones.enter,
                this.zones.exit,
                student.lastEvent || null,
                this.daysToCheck,
                now
            );
            if (student.currentStatus !== next) {
                student.currentStatus = next;
            }
        }
    }

    /**
     * Отправка запросов к API PERCo-Web
     * @param {string} method - HTTP метод (GET, POST, PUT, DELETE)
     * @param {string} apiPath - Путь к API endpoint
     * @param {Object} queryParams - Параметры запроса
     * @param {Object} headers - Заголовки запроса
     * @param {Object} body - Тело запроса
     * @param {boolean} _isRetry - признак повтора после перевыпуска токена (защита от зацикливания)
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
        for (const key in queryParams) {
            if (Object.hasOwn(queryParams, key)) url.searchParams.set(key, queryParams[key]);
        }

        // Отчёт о проходах страницей rows=5000 отвечает ~18 с; остальным запросам хватает 30 с.
        const timeoutMs = apiPath === '/api/accessReports/events' ? 60_000 : 30_000;
        const response = await fetch(url.href, {
            method: method,
            headers: headers,
            body: method !== 'GET' && method !== 'HEAD' ? JSON.stringify(body) : null, // Добавляем тело запроса только для методов, которые его поддерживают
            signal: AbortSignal.timeout(timeoutMs),
        }).catch((error) => {
            throw new Error(`❌ Fetching '${apiPath}' failed: ${error.message}`);
        });

        if (!response.ok) {
            const responseText = await response.text();
            let responseBody = {};

            try {
                responseBody = JSON.parse(responseText);
            } catch {
                responseBody = { raw: responseText }
            }

            const error = new Error(`❌ Fetching '${apiPath}' failed: ${response.status} ${response.statusText}`);

            error.status = response.status;
            error.statusText = response.statusText;
            error.responseBody = responseBody;

            if (response.status === 401) {
                error.isAuthError = true;
                console.log("❌ PERCo-Web auth error");

                // Single-flight перевыпуск токена: повтор после 401 — только для не-auth-путей
                // и только один раз (_isRetry), иначе зацикливаемся на протухшем токене.
                if (apiPath !== '/api/system/auth' && !_isRetry) {
                    // Обновляем токен только если его ещё не сменил параллельный refresh.
                    if (this.token === usedToken) {
                        try {
                            await this._refreshTokenSingleFlight();
                        } catch {
                            throw error; // первичная 401-ошибка важнее ошибки перевыпуска
                        }
                        console.log(`↻ Retrying '${apiPath}' after token refresh`);
                    } else {
                        console.log(`↻ Retrying '${apiPath}' with current token`);
                    }
                    return this._fetch(method, apiPath, queryParams, { 'Authorization': `Bearer ${this.token}` }, body, true);
                }
            }

            throw error;
        }

        return response.json();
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
     * @returns {Promise<void>}
     * @throws {Error} если PERCo вернул пустой или нестроковый токен
     */
    async _getNewToken() {
        const percoTokenResponse = await this._fetch(
            'POST',
            '/api/system/auth',
            {},
            {},
            { 'login': this.login, 'password': this.password }
        );

        const token = percoTokenResponse && percoTokenResponse.token;
        if (typeof token !== 'string' || !token.trim()) {
            throw new Error('Invalid auth token in PERCo response');
        }

        this.token = token; // Обновляем токен в экземпляре класса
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

        // Базовый список студентов
        const studentsListRawData = studentsListResponse.map(row => ({
            id: row.id,
            name: [row.last_name, row.first_name, row.middle_name].filter(Boolean).join(' ')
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
            if (failedCards.length > 0) break;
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
     * Получает последние события прохода за окно daysToFetch дней и находит самое свежее
     * для каждого пользователя. Пагинация `/api/accessReports/events` по `page`: окно dateBegin/dateEnd
     * заморожено на все страницы, ориентир окончания — `records` (общее число записей; `total` —
     * не общее число) или пустая страница. Самое свежее событие побеждает при любом порядке страниц
     * (сравнение времени), поэтому «desc»-страницы не затирают более свежие.
     * @param {number} [daysToFetch=this.daysToCheck] - глубина окна отчёта в днях
     * @returns {Promise<Map<number, object>>} Map, где ключ - user_id, значение - объект последнего события
     */
    async _processLastEvents(daysToFetch = this.daysToCheck) {
        // 5000 строк на страницу: у PERCo страница с 1000 строк отвечает ~18 с,
        // а 14-дневный отчёт по общежитиям (~20 тыс. строк) укладывается в 5 страниц.
        const rowsPerPage = 5000;
        const endDate = new Date();
        const startDate = new Date();
        startDate.setDate(endDate.getDate() - daysToFetch);

        // Окно замораживается на все страницы пагинации.
        const dateBegin = helper.formatDate(startDate);
        const dateEnd = helper.formatDate(endDate);

        console.log(`  🔸 Date start: ${dateBegin}`);
        console.log(`  🔸 Date end: ${dateEnd}`);
        console.log(`  🔸 Events pagination: rows per page = ${rowsPerPage}`);

        const lastEvents = new Map();
        const seenKeys = new Set();
        let page = 1;
        let records = null;
        let processedUnique = 0;

        while (page <= MAX_EVENT_PAGES) {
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
                // В /api/accessReports/events поле id — порядковый номер строки на странице (1..rows),
                // не глобальный ID события: дедуплицировать по event.id нельзя (выбросит страницы 2+).
                const eventKey = `${event.user_id}|${event.time_label}|${event.zone_exit_id ?? event.zone_exit}|${event.zone_enter_id ?? event.zone_enter}`;
                if (seenKeys.has(eventKey)) continue;
                seenKeys.add(eventKey);
                processedUnique += 1;

                const prev = lastEvents.get(event.user_id);
                if (!prev) {
                    lastEvents.set(event.user_id, event);
                    continue;
                }
                const eventTime = helper.parseEventTime(event.time_label);
                const prevTime = helper.parseEventTime(prev.time_label);
                if (helper.isNewerEvent(event.time_label, prev.time_label)) {
                    lastEvents.set(event.user_id, event);
                } else if (
                    Number.isFinite(eventTime) &&
                    eventTime === prevTime &&
                    helper.isDormEvent(this.zones.enter, { from: event.zone_exit, to: event.zone_enter }) &&
                    !helper.isDormEvent(this.zones.enter, { from: prev.zone_exit, to: prev.zone_enter })
                ) {
                    lastEvents.set(event.user_id, event);
                }
            }

            if (records === null && typeof eventsResponse.records === 'number') {
                records = eventsResponse.records;
            }
            if (records !== null && processedUnique >= records) break;

            page += 1;
        }

        if (page > MAX_EVENT_PAGES) {
            console.warn(`⚠️ Events pagination stopped at MAX_EVENT_PAGES=${MAX_EVENT_PAGES}`);
        }

        console.log(`  🔸 Processed ${processedUnique} unique events rows (${Math.min(page, MAX_EVENT_PAGES)} page(s)), found last events for ${lastEvents.size} unique users.`);
        return lastEvents;
    }

    /**
     * Точечно догружает последний проход для студентов со статусом unknown:
     * запрос по общежитиям (rooms) заполняет lastEvent и, если проход свежий
     * (не старше daysToCheck), пересчитывает статус и удаляет lastAnyEvent;
     * иначе запрос без rooms даёт справочный lastAnyEvent. Ошибка одного
     * пользователя не роняет цикл.
     * @param {Array<number>} ids - id студентов-кандидатов
     * @returns {Promise<void>}
     */
    async _lookupLastPassesForUnknown(ids) {
        if (!Array.isArray(ids) || ids.length === 0) return;

        const dateBegin = UNKNOWN_LOOKUP_START_DATE;
        const dateEnd = helper.formatDate(new Date());
        const pending = [];

        for (const id of ids) {
            const entry = this.studentsData.get(id);
            if (!entry || entry.currentStatus !== statuses.unknown) continue;
            // undefined — ещё не дозапрашивали; null/объект — уже проверили (не повторяем каждый тик).
            if (entry.lastAnyEvent !== undefined) continue;
            pending.push(id);
        }

        const toStoredEvent = (row) => (
            row && typeof row.time_label === 'string' && row.time_label.trim()
                ? { time: row.time_label, from: row.zone_exit, to: row.zone_enter }
                : null
        );

        let nextIndex = 0;
        const worker = async () => {
            while (nextIndex < pending.length) {
                const id = pending[nextIndex];
                nextIndex += 1;
                const entry = this.studentsData.get(id);
                if (!entry || entry.currentStatus !== statuses.unknown) continue;

                const startLastEvent = entry.lastEvent;
                const baseQuery = {
                    dateBegin,
                    dateEnd,
                    sidx: 'time_label',
                    sord: 'desc',
                    division: this.divisions_id.students,
                    userIds: String(id),
                    rows: 1,
                    page: 1,
                };

                let dormResponse;
                try {
                    dormResponse = await this._fetch('GET', '/api/accessReports/events', {
                        ...baseQuery,
                        rooms: this.zones.ids,
                    });
                } catch (e) {
                    console.warn(`⚠️ Last pass lookup failed (dorm): ${e.message}`);
                    continue;
                }

                let anyResponse = null;
                let anyFailed = false;
                try {
                    anyResponse = await this._fetch('GET', '/api/accessReports/events', baseQuery);
                } catch (e) {
                    anyFailed = true;
                    console.warn(`⚠️ Last pass lookup failed (any): ${e.message}`);
                }

                // Push-событие, применённое во время запроса, уже обновило lastEvent/статус.
                const current = this.studentsData.get(id);
                if (!current || current.currentStatus !== statuses.unknown || current.lastEvent !== startLastEvent) {
                    continue;
                }

                if (current.lastEvent === undefined) {
                    current.lastEvent = null;
                    this.changeSeq += 1;
                }
                const foundDorm = toStoredEvent(dormResponse && Array.isArray(dormResponse.rows) ? dormResponse.rows[0] : null);
                if (foundDorm) {
                    const existing = current.lastEvent;
                    if (!helper.isDormEvent(this.zones.enter, existing) || helper.isNewerEvent(foundDorm.time, existing && existing.time)) {
                        current.lastEvent = foundDorm;
                        this.changeSeq += 1;
                        const nextStatus = helper.determineFreshStudentStatus(
                            this.zones.enter,
                            this.zones.exit,
                            foundDorm,
                            this.daysToCheck
                        );
                        if (nextStatus !== statuses.unknown) {
                            current.currentStatus = nextStatus;
                            delete current.lastAnyEvent;
                            this.changeSeq += 1;
                            continue;
                        }
                    }
                }

                if (anyFailed) continue; // lastAnyEvent остаётся undefined и повторится в следующем тике
                const foundAny = toStoredEvent(anyResponse && Array.isArray(anyResponse.rows) ? anyResponse.rows[0] : null);
                current.lastAnyEvent = foundAny
                    && helper.isNewerEvent(foundAny.time, current.lastEvent && current.lastEvent.time)
                    ? foundAny
                    : null;
                this.changeSeq += 1;
            }
        };

        const workers = [];
        const workerCount = Math.min(UNKNOWN_LOOKUP_CONCURRENCY, pending.length);
        for (let i = 0; i < workerCount; i += 1) {
            workers.push(worker());
        }
        await Promise.all(workers);
    }

    /**
     * Есть ли незаписанные изменения в памяти.
     * @returns {boolean}
     */
    _isDirty() {
        return this.pendingPersist || this.persistedVersion < this.changeSeq;
    }

    /**
     * Один отложенный повтор записи при dirty: 5s → 15s → 30s → 60s → 60s…
     * Не двигает метки сверки и не запускается при recovery-ожидании.
     */
    _scheduleDirtyRetry() {
        if (this._dirtyRetryTimer || this._cacheRecoveryPending) return;
        const delay = DIRTY_RETRY_DELAYS_MS[Math.min(this._dirtyBackoffIndex, DIRTY_RETRY_DELAYS_MS.length - 1)];
        this._dirtyBackoffIndex += 1;
        this._dirtyRetryTimer = setTimeout(() => {
            this._dirtyRetryTimer = null;
            if (this._isDirty()) this._queueWrite();
        }, delay);
        if (typeof this._dirtyRetryTimer.unref === 'function') this._dirtyRetryTimer.unref();
    }

    /**
     * Успешная запись сбрасывает backoff и единственный таймер повтора.
     */
    _resetDirtyRetry() {
        if (this._dirtyRetryTimer) {
            clearTimeout(this._dirtyRetryTimer);
            this._dirtyRetryTimer = null;
        }
        this._dirtyBackoffIndex = 0;
    }

    /**
     * Ставит запись кэша в общую очередь промисов с версией снимка.
     * Все вызовы dbService.write() в сервисе идут только через неё: параллельные
     * писатели (фоновый цикл и обработчик событий) не смешивают снимки файла.
     * Резолвится признаком успеха именно своей записи; очередь никогда не реджектит.
     * @param {{allowRecovery?: boolean}} [options]
     * @returns {Promise<boolean>} true — кэш записан, false — запись упала или подавлена
     */
    _queueWrite({ allowRecovery = false } = {}) {
        if (this._cacheRecoveryPending && !allowRecovery) {
            return Promise.resolve(false);
        }
        const requestedVersion = this.changeSeq;
        if (!allowRecovery && this._writePending && this._queuedWriteVersion === requestedVersion) {
            return this._writeQueue;
        }
        this._writePending = true;
        this._queuedWriteVersion = Math.max(this._queuedWriteVersion ?? 0, requestedVersion);

        const result = this._writeQueue
            .then(() => {
                const snapshotVersion = this.changeSeq;
                this._queuedWriteVersion = Math.max(this._queuedWriteVersion ?? 0, snapshotVersion);
                return dbService.write(this.studentsData).then(() => snapshotVersion);
            })
            .then((snapshotVersion) => {
                this.persistedVersion = Math.max(this.persistedVersion, snapshotVersion);
                if (this.persistedVersion >= this.changeSeq) this.pendingPersist = false;
                // Единственный владелец снятия recovery-флага — до планирования follow-up.
                if (allowRecovery) this._cacheRecoveryPending = false;
                this._resetDirtyRetry();
                if (this.changeSeq > snapshotVersion) this._queueWrite();
                return true;
            }, (e) => {
                console.error('❌ Cache write failed:', e.message);
                this.pendingPersist = true;
                this._scheduleDirtyRetry();
                return false;
            })
            .finally(() => {
                if (this._writeQueue === result) this._writePending = false;
            });
        this._writeQueue = result;
        return result;
    }

    /**
     * Атомарная попытка ручного запуска обновления с паузой.
     * При занятом локе возвращает 'busy' без оценки времени; пауза возвращает
     * остаток в секундах для сообщения клиенту.
     * @returns {{status: 'started'|'busy'|'cooldown', retryAfterSec?: number}}
     */
    startManualUpdate() {
        if (!this._initDone || this.isUpdating) {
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
     * Выполняет работу под общим локом занятости; после освобождения рассылает
     * SSE-сигнал (для циклов, а не короткой push-записи) и запускает отложенные
     * плановые триггеры.
     * @param {Function} fn - асинхронная работа (уже внутри лока)
     * @param {'full'|'roster'|'events'} kind - тип цикла
     */
    async _withLock(fn, kind = 'full') {
        this.isUpdating = true;
        this._activeLockKind = kind;
        try {
            await fn();
        } finally {
            this._activeLockKind = null;
            this.isUpdating = false;
            this.broadcastUpdate();
            this._flushCoalesced();
        }
    }

    /**
     * Снимок ссылок на lastEvent до правок цикла: push-событие, применённое из /api/event
     * во время цикла, заменяет объект — по смене ссылки блок выставления unknown
     * пропускает такого студента и не гасит его свежий статус.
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
     * Запускает плановый цикл по виду триггера.
     * @param {'roster'|'events'} kind
     */
    _runScheduled(kind) {
        if (kind === 'roster') {
            this.syncRoster();
        } else {
            this.reconcileEvents();
        }
    }

    /**
     * Плановый триггер по таймеру ('roster' | 'events'): при занятом локе — откладывает
     * (один отложенный запуск после освобождения лока), а не пропускает до следующего периода.
     * @param {'roster'|'events'} kind
     */
    _triggerScheduled(kind) {
        if (this.isUpdating) {
            this._pendingScheduled.add(kind);
            console.log(`⏳ ${kind} sync deferred: lock busy`);
            return;
        }
        this._runScheduled(kind);
    }

    /**
     * Запускает отложенные плановые триггеры после освобождения лока. Если лок снова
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
            this._runScheduled(kind);
        }
    }

    /**
     * Полный цикл: ростер + сверка событий последовательно под общим локом (старт и ручной POST).
     * Файл пишется и lastSuccessfulUpdate двигается только в _reconcileEventsWork после успеха.
     * @returns {Promise<void>}
     */
    async _runFullUpdate() {
        if (this.isUpdating) return;
        console.log('⏳ Starting full update (roster + events)...');

        try {
            await this._withLock(async () => {
                // Снимок до всех await цикла: push-события во время ростера тоже защищены.
                const lastEventRefs = this._snapshotLastEventRefs();
                await this._syncRosterWork();
                // Ростер уже изменил память: сигналим вкладкам, не снимая лок 'full'
                // (meta.isUpdating остаётся true до конца сверки).
                this.broadcastUpdate();
                // Merge ростера изменил память — помечаем незаписанные изменения;
                // плановый syncRoster() этого не делает.
                this.changeSeq += 1;
                this.pendingPersist = true;
                const written = await this._reconcileEventsWork(lastEventRefs, this.daysToCheck, { allowRecovery: true });
                if (!written) {
                    if (this._cacheRecoveryPending) {
                        console.warn('⚠️ Full update cache write did not succeed; recovery flag kept');
                    } else {
                        console.warn('⚠️ Full update cache write did not succeed; deferred dirty-retry will persist memory');
                    }
                }
            }, 'full');
        } catch (e) {
            console.error('❌ An error occurred during full data update:', e);
        }
    }

    /**
     * Общий запуск планового цикла под локом: проверка занятости, логи старта/итога/ошибки.
     * @param {'full'|'roster'|'events'} kind - тип цикла
     * @param {string} label - имя цикла для логов
     * @param {Function} fn - асинхронная работа внутри лока
     * @returns {Promise<void>}
     */
    async _runLocked(kind, label, fn) {
        if (this.isUpdating) {
            console.log(`⚠️ ${label} skipped: update already in progress`);
            return;
        }

        console.log(`⏳ ${label} started...`);
        try {
            await this._withLock(fn, kind);
            console.log(`✅ ${label} finished.`);
        } catch (e) {
            console.error(`❌ ${label} failed:`, e);
        }
    }

    /**
     * Плановая синхронизация ростера (каждые ROSTER_SYNC_HOURS): состав и комнаты.
     * Статусы выживших не сбрасывает, новичкам ставит unknown; файл не пишет —
     * запись только в полном цикле с reconcile (иначе монитор на до 2 ч показал бы всех 🟡).
     * @returns {Promise<void>}
     */
    async syncRoster() {
        await this._runLocked('roster', 'Roster sync', () => this._syncRosterWork());
    }

    /**
     * Окно плановой сверки: 4..14 дней от последней успешной записи сверки,
     * а при отсутствии/будущем времени — полные daysToCheck (14) дней.
     * @returns {number}
     */
    _getReconcileDaysToFetch() {
        if (this._lastReconcileAt === null) return this.daysToCheck;
        const elapsedMs = Date.now() - this._lastReconcileAt;
        if (elapsedMs < 0) return this.daysToCheck;
        return Math.min(this.daysToCheck, Math.max(RECONCILE_MIN_DAYS, Math.ceil(elapsedMs / 86400000) + 1));
    }

    /**
     * Плановая сверка событий прохода (каждые EVENTS_SYNC_HOURS): статусы по последним
     * событиям за окно 4..14 дней, остальным — пересчёт по 14-дневному порогу или unknown;
     * запись файла и lastSuccessfulUpdate.
     * @returns {Promise<void>}
     */
    async reconcileEvents() {
        await this._runLocked('events', 'Events reconcile', async () => {
            const lastEventRefs = this._snapshotLastEventRefs();
            await this._reconcileEventsWork(lastEventRefs, this._getReconcileDaysToFetch());
        });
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
     * Сверка событий: последние события за daysToFetch (пагинация), статусы по
     * zones.enter/exit; студентам без события — пересчёт по 14-дневному порогу или
     * явный unknown (но не гасим свежий push-статус, применённый во время цикла).
     * Запись файла, обновление _lastReconcileAt и lastSuccessfulUpdate.
     * @param {Map<number, object>} lastEventRefs - снимок ссылок lastEvent до старта цикла
     * @param {number} [daysToFetch=this.daysToCheck] - глубина окна отчёта в днях
     * @param {{allowRecovery?: boolean}} [options]
     * @returns {Promise<boolean>} true — явная запись кэша успешна
     */
    async _reconcileEventsWork(lastEventRefs, daysToFetch = this.daysToCheck, { allowRecovery = false } = {}) {
        const lastEvents = await this._processLastEvents(daysToFetch);
        let fieldsChanged = false;

        // Применяем последние события; отчёт PERCo авторитетен при равном времени,
        // чтобы исправлять перевёрнутые push-события за ту же секунду.
        for (const [id, event] of lastEvents.entries()) {
            const studentEntry = this.studentsData.get(id);
            if (!studentEntry) continue;

            const eventTime = helper.parseEventTime(event.time_label);
            if (!Number.isFinite(eventTime)) continue;

            const stored = studentEntry.lastEvent;
            const storedTime = stored && stored.time ? helper.parseEventTime(stored.time) : NaN;
            const sameTime = Number.isFinite(storedTime) && eventTime === storedTime;
            if (!sameTime && !helper.isNewerEvent(event.time_label, stored && stored.time)) {
                continue;
            }

            const nextEvent = {
                time: event.time_label,
                from: event.zone_exit,
                to: event.zone_enter,
            };
            const nextStatus = helper.determineFreshStudentStatus(this.zones.enter, this.zones.exit, nextEvent, this.daysToCheck);

            if (
                Number.isFinite(storedTime) &&
                eventTime === storedTime &&
                stored &&
                stored.from === nextEvent.from &&
                stored.to === nextEvent.to &&
                studentEntry.currentStatus === nextStatus
            ) {
                continue;
            }

            studentEntry.lastEvent = nextEvent;
            studentEntry.currentStatus = nextStatus;
            delete studentEntry.lastAnyEvent;
            fieldsChanged = true;
        }

        // Студенты без события в выборке за daysToFetch: при коротком окне статус
        // пересчитывается по 14-дневному порогу (проход 5–14 дней сохраняет правдивый
        // статус), при полном окне — явный unknown. lastEvent при этом сохраняется.
        for (const studentEntry of this.studentsData.values()) {
            if (!lastEvents.has(studentEntry.id)) {
                // Push-событие, применённое во время цикла, свежее выборки:
                // статус не гасим до следующего цикла, иначе запись кладёт
                // unknown поверх свежего статуса от прохода.
                if (studentEntry.lastEvent !== lastEventRefs.get(studentEntry.id)) {
                    continue;
                }
                if (studentEntry.lastEvent === undefined) {
                    studentEntry.lastEvent = null;
                    fieldsChanged = true;
                }
                if (daysToFetch < this.daysToCheck) {
                    const nextStatus = helper.determineFreshStudentStatus(
                        this.zones.enter,
                        this.zones.exit,
                        studentEntry.lastEvent,
                        this.daysToCheck
                    );
                    if (studentEntry.currentStatus !== nextStatus) {
                        studentEntry.currentStatus = nextStatus;
                        fieldsChanged = true;
                    }
                } else if (studentEntry.currentStatus !== statuses.unknown) {
                    studentEntry.currentStatus = statuses.unknown;
                    fieldsChanged = true;
                }
            }
        }
        if (fieldsChanged) this.changeSeq += 1;

        // Точечная догрузка последнего прохода для unknown без свежего события:
        // push, обновивший lastEvent во время цикла, пропускаем (ссылка изменилась).
        // undefined и null считаем эквивалентными, чтобы новые/старые записи без события
        // не пропускались до следующего цикла.
        const unknownLookupIds = [];
        for (const [id, studentEntry] of this.studentsData.entries()) {
            if (studentEntry.currentStatus !== statuses.unknown) continue;
            if (studentEntry.lastEvent !== (lastEventRefs.get(id) ?? null)) continue;
            unknownLookupIds.push(id);
        }
        await this._lookupLastPassesForUnknown(unknownLookupIds);

        // Сохраняем обновленный кэш в файл через общую очередь записи.
        // lastSuccessfulUpdate и _lastReconcileAt двигаются только при успехе этой явной записи.
        const written = await this._queueWrite({ allowRecovery });
        if (written) {
            this._lastReconcileAt = Date.now();
            this.lastSuccessfulUpdate = new Date();
        }

        let unknownCount = 0;
        for (const student of this.studentsData.values()) {
            if (student.currentStatus === statuses.unknown) unknownCount++;
        }

        const unknownPct = this.studentsData.size > 0
            ? Math.round((unknownCount / this.studentsData.size) * 100)
            : 0;
        console.log(`✅ Update finished. -> 'unknown' status: ${unknownCount}/${this.studentsData.size} (~${unknownPct}%)`);

        console.log("");
        return written;
    }

    /**
     * Применение входящего push-события прохода PERCo.
     * Валидация на каждой записи до изменения состояния; принятое событие
     * синхронно обновляет память и сразу рассылает SSE, а диск догоняет
     * через версионированную очередь записи без блокировки лока обновления.
     * lastSuccessfulUpdate не двигает (это не полный цикл обновления).
     * @param {Object} payload - разобранное JSON-тело события PERCo
     */
    async applyExternalEvent(payload) {
        // Прочие типы событий (131072, 5107, 5108, 31) — молча 200 без изменений.
        if (!payload || payload.event_type !== 17) return;

        const studentId = Number(payload.user_id);
        const student = Number.isFinite(studentId) ? this.studentsData.get(studentId) : undefined;
        if (!student) return;

        const eventTime = helper.parseEventTime(payload.time_label);
        if (!Number.isFinite(eventTime)) {
            console.log('⚠️ Event rejected: unparsable time');
            return;
        }

        if (eventTime > Date.now() + helper.FUTURE_TOLERANCE_MS) {
            console.log('⚠️ Event rejected: event in the future');
            return;
        }

        // PERCo eventAction шлёт статическую пару (in_id, out_id) контроллера, поэтому
        // направление берём строго из карты zones.readers по (device_id, resource_number).
        const deviceId = Number(payload.device_id);
        const resourceNumber = Number(payload.resource_number);
        const readerKey = (Number.isInteger(deviceId) && Number.isInteger(resourceNumber))
            ? `${deviceId}:${resourceNumber}`
            : null;
        const direction = readerKey && this.zones.readers ? this.zones.readers[readerKey] : null;
        if (!direction) {
            console.log(`⚠️ Event rejected: unknown reader (${payload.device_id}:${payload.resource_number}, z1=${payload.access_zone_id1}, z2=${payload.access_zone_id2})`);
            return;
        }

        const appliedEvent = {
            time: payload.time_label,
            from: direction.from,
            to: direction.to,
        };

        // Проход не через турникет общежития не меняет статус и lastEvent.
        if (!helper.isDormEvent(this.zones.enter, appliedEvent)) {
            console.log('⚠️ Event ignored: not a dorm pass');
            return;
        }

        // Старше или равно уже сохранённому lastEvent — отбрасываем.
        if (!helper.isNewerEvent(payload.time_label, student.lastEvent && student.lastEvent.time)) {
            console.log('⚠️ Event rejected: older than stored event');
            return;
        }

        student.lastEvent = appliedEvent;
        student.currentStatus = helper.determineFreshStudentStatus(this.zones.enter, this.zones.exit, appliedEvent, this.daysToCheck);
        delete student.lastAnyEvent;

        // Лента последних push-проходов общежития для тултипа «Всего» (только в памяти).
        const hostelKey = this.zones.enter.find((name) => String(student.hostel || '').startsWith(name));
        if (hostelKey) {
            const recent = this._recentEvents.get(hostelKey) || [];
            recent.unshift({
                hostelRoom: student.hostelRoom,
                name: student.name,
                time: appliedEvent.time,
                from: appliedEvent.from,
                to: appliedEvent.to,
            });
            recent.sort((a, b) => helper.parseEventTime(b.time) - helper.parseEventTime(a.time));
            this._recentEvents.set(hostelKey, recent.slice(0, RECENT_EVENTS_LIMIT));
        }

        this.changeSeq += 1;
        this.broadcastUpdate();

        // Память первична: ошибка диска не отменяет проход, а backoff не стартует заново.
        if (!this._dirtyRetryTimer && !this._cacheRecoveryPending) {
            this._queueWrite();
        }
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
            'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
        res.write(': ok\n\n');

        let heartbeat = null;
        const cleanup = () => {
            if (heartbeat) clearInterval(heartbeat);
            this._sseClients.delete(res);
        };

        this._sseClients.set(res, cleanup);

        heartbeat = setInterval(() => {
            try {
                res.write(': ping\n\n');
            } catch {
                cleanup(); // сокет мёртв — чистим реестр и останавливаем таймер
            }
        }, 25 * 1000);

        res.on('close', cleanup);
        res.on('error', cleanup);
    }

    /**
     * Сигнал «обновитесь» всем открытым вкладкам. Транслируется только событие,
     * не данные студентов (ПДн в поток не попадают). Мёртвый сокет чистится вместе с heartbeat.
     */
    broadcastUpdate() {
        for (const [res, cleanup] of this._sseClients) {
            try {
                res.write('event: update\ndata: {}\n\n');
            } catch {
                cleanup();
            }
        }
    }

    /**
     * Возвращает список студентов указанного общежития из актуального снимка в памяти.
     * Фильтрация по префиксу: поле «Общежитие» в PERCo содержит адрес в скобках
     * («Общежитие №1 (ул. ...)»), поэтому точное равенство не подходит.
     * @param {string} hostelName - Название общежития
     * @returns {Array<object>}
     */
    getStudents(hostelName) {
        const studentsDataArray = Array.from(this.studentsData.values());
        return studentsDataArray.filter(student => String(student.hostel || '').startsWith(hostelName));
    }

    /**
     * Возвращает последние принятые push-события указанного общежития из памяти.
     * @param {string} hostelName - Название общежития
     * @returns {Array<object>}
     */
    getRecentEvents(hostelName) {
        return this._recentEvents.get(hostelName) || [];
    }
}

// Экспортируем экземпляр класса PercoService (это синглтон, т.е. один единственный экземпляр класса
// на весь проект, глобальная точка). Экспортируем не сам класс (чертеж), а уже готовый объект (дом)
module.exports = new PercoService();
