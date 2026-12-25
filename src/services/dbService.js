/**
 * Сервис для работы с файлом базы данных
 * Обеспечивает чтение, атомарную запись и получение сведений о файле students.db.json
 */
const fs = require('fs').promises;
const { dir } = require('../utils/helpers');

const DB_PATH = dir('students.db.json');
const DB_TMP_PATH = `${DB_PATH}.tmp`;

class DBService {
    /**
     * Атомарно записывает данные о студентах в students.db.json:
     * сначала во временный файл, затем заменяет основной через rename().
     * @param {Map} studentsDataMap - Map с данными о студентах
     * @returns {Promise<void>}
     */
    async write(studentsDataMap) {
        const studentsObject = Object.fromEntries(studentsDataMap);
        const content = JSON.stringify(studentsObject, null, 2);
        try {
            await fs.writeFile(DB_TMP_PATH, content);
            // На Windows антивирус или индексатор иногда на долю секунды держат файл (EPERM/EBUSY).
            for (let attempt = 0; attempt < 3; attempt += 1) {
                try {
                    await fs.rename(DB_TMP_PATH, DB_PATH);
                    return;
                } catch (e) {
                    const retryable = e.code === 'EPERM' || e.code === 'EBUSY';
                    if (!retryable || attempt === 2) throw e;
                    await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
                }
            }
        } catch (e) {
            await fs.unlink(DB_TMP_PATH).catch(() => {});
            throw e;
        }
    }

    /**
     * Чтение данных о студентах из файла
     * @returns {Promise<Map>} Map с данными о студентах
     */
    async read() {
        try {
            const studentsData = await fs.readFile(DB_PATH, 'utf-8');
            if (studentsData.trim() === '') {
                return new Map();
            }
            const studentsObject = JSON.parse(studentsData);
            return new Map(Object.entries(studentsObject).map(([key, value]) => [Number(key), value]))
        } catch (e) {
            if (e.code === 'ENOENT') {
                return new Map();
            }
            throw e;
        }
    }

    /**
     * Получение сведений о файле базы данных (время изменения mtime для сверки актуальности)
     * @returns {Promise<import('fs').Stats|null>} Stats файла или null, если файл отсутствует
     */
    async getStat() {
        try {
            return await fs.stat(DB_PATH);
        } catch (e) {
            if (e.code === 'ENOENT') return null;
            throw e;
        }
    }
}

// Экспортируем экземпляр класса (синглтон)
module.exports = new DBService();
