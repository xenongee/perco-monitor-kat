// Диагностический приёмник запросов от PERCo (POST /api/test).
// Принимает только POST /api/test (остальное — 404). В лог-файл (JSON lines) пишет только
// структуру: метод, путь, имена заголовков, ключи/типы значений тела и не-ПДн поля
// события прохода (device_id, resource_number, access_zone_id1/2, event_type, time_label).
// Значения Authorization, ФИО, номера карт и чужие user_id НЕ логируются.
//
// Запуск: node tools/perco-test-server.js [logPath]
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

const PORT = Number(process.env.PERCO_TEST_PORT || 8777);
const HOST = process.env.PERCO_TEST_HOST || '0.0.0.0';
const LOG_PATH = process.argv[2] || path.resolve(__dirname, '..', '.perco-test-webhook.log');
const MAX_BODY_BYTES = 1024 * 1024;
const TARGET_USER_ID = Number(process.env.PERCO_TEST_USER_ID || 326);

const SAFE_EVENT_FIELDS = [
  'id',
  'event_type',
  'time_label',
  'device_id',
  'resource_number',
  'access_zone_id1',
  'access_zone_id2',
  'event_resource_type_id',
  'event_subcategory_id',
  'isProcessing',
];

/**
 * Описывает тип значения для лога без раскрытия содержимого
 * @param {*} value любое значение из разобранного JSON
 * @returns {string} 'null' | 'array(N)' | typeof-тип
 */
function describeValue(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return `array(${value.length})`;
  return typeof value;
}

/**
 * Выбирает из события прохода только не-ПДн поля и обезличенный тег пользователя
 * @param {Object} parsed разобранный JSON-объект события
 * @returns {Object} безопасные поля события и userTag
 */
function extractSafeEventData(parsed) {
  const safe = {};
  for (const key of SAFE_EVENT_FIELDS) {
    if (key in parsed) safe[key] = parsed[key];
  }
  if ('user_id' in parsed) {
    const uid = Number(parsed.user_id);
    safe.userTag = Number.isFinite(uid) && uid === TARGET_USER_ID ? 'target' : (parsed.user_id == null ? null : 'other');
  }
  return safe;
}

/**
 * Описывает JSON-строку: поля-типы и безопасные поля события либо ошибку разбора
 * @param {string} text исходный текст тела
 * @param {string} okKind метка bodyKind для валидного JSON-объекта
 * @param {string} invalidKind метка bodyKind для невалидного JSON
 * @param {number} bodyLength длина тела в байтах
 * @returns {Object} описание тела для лога
 */
function describeJsonObject(text, okKind, invalidKind, bodyLength) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const fields = Object.fromEntries(Object.entries(parsed).map(([k, v]) => [k, describeValue(v)]));
      return { bodyKind: okKind, fields, event: extractSafeEventData(parsed) };
    }
    return { bodyKind: 'json', valueType: describeValue(parsed) };
  } catch {
    return { bodyKind: invalidKind, bodyBytes: bodyLength };
  }
}

/**
 * Описывает тело запроса по Content-Type, не логируя значения полей
 * @param {Buffer} bodyBuffer сырое тело запроса
 * @param {string|undefined} contentType заголовок Content-Type
 * @returns {Object} описание тела для лога
 */
function describeBody(bodyBuffer, contentType) {
  const text = bodyBuffer.toString('utf8');
  if (!text) return { bodyKind: 'empty', bodyBytes: 0 };

  if ((contentType || '').includes('application/json')) {
    return describeJsonObject(text, 'json-object', 'invalid-json', bodyBuffer.length);
  }

  if ((contentType || '').includes('application/x-www-form-urlencoded')) {
    // PERCo шлёт сырой JSON-объект с этим Content-Type: парсим его, чтобы не
    // писать в лог всю строку (user_id, identifier и прочие значения) как ключ.
    if (text.trimStart().startsWith('{')) {
      return describeJsonObject(text, 'urlencoded-json-object', 'urlencoded-invalid-json', bodyBuffer.length);
    }
    const keys = [...new URLSearchParams(text).keys()];
    return { bodyKind: 'urlencoded', fields: Object.fromEntries(keys.map((k) => [k, 'string'])) };
  }

  return { bodyKind: 'raw', bodyBytes: bodyBuffer.length };
}

/**
 * Дописывает строку JSON в лог-файл и дублирует её в консоль
 * @param {Object} entry запись для журнала
 * @returns {void}
 */
function log(entry) {
  const line = JSON.stringify(entry) + '\n';
  fs.appendFileSync(LOG_PATH, line, 'utf8');
  console.log(line.trim());
}

const server = http.createServer((req, res) => {
  const chunks = [];
  let size = 0;

  req.on('data', (chunk) => {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  });

  req.on('end', () => {
    let url;
    try {
      url = new URL(req.url, 'http://localhost');
    } catch {
      url = null;
    }

    if (req.method !== 'POST' || !url || url.pathname !== '/api/test') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: 'Not found' }));
      return;
    }

    log({
      at: new Date().toISOString(),
      method: req.method,
      path: url.pathname,
      queryKeys: [...url.searchParams.keys()],
      headerNames: Object.keys(req.headers),
      contentType: req.headers['content-type'] || null,
      ...describeBody(Buffer.concat(chunks), req.headers['content-type']),
    });

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  });
});

server.listen(PORT, HOST, () => {
  const msg = `PERCO_TEST_LISTENING http://${HOST === '0.0.0.0' ? '192.168.15.50' : HOST}:${PORT}/api/test`;
  console.log(msg);
  try {
    fs.appendFileSync(LOG_PATH, JSON.stringify({ at: new Date().toISOString(), event: 'listening', port: PORT }) + '\n', 'utf8');
  } catch { /* лог недоступен — не критично */ }
});
