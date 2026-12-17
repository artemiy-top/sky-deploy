import { Database } from 'bun:sqlite';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

/** Очередь по ключу внутри процесса: run стартует после завершения предыдущего. */
const locks = new Map<string, Promise<void>>();

/** Отдельная база только для межпроцессных блокировок, чтобы не конфликтовать с записями состояния. */
let lockDb: Database | null = null;

function db(): Database {
	if (lockDb === null) {
		const stateFile = process.env.SKY_STATE_FILE;
		const file = process.env.SKY_LOCKS_FILE
			?? (stateFile !== undefined && stateFile !== '' ? join(dirname(stateFile), 'locks.sqlite') : join(tmpdir(), 'sky-deploy-locks.sqlite'));
		mkdirSync(dirname(file), { recursive: true });
		lockDb = new Database(file, { create: true });
		// Короткий busy_timeout: ожидание делаем сами, через setTimeout — чтобы не блокировать event loop.
		lockDb.exec('PRAGMA busy_timeout = 100');
		lockDb.exec('CREATE TABLE IF NOT EXISTS locks (name TEXT PRIMARY KEY)');
	}
	return lockDb;
}

function acquireDb(key: string): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	const attempt = () => {
		try {
			db().run('INSERT INTO locks (name) VALUES (?)', [key]);
			resolve();
		} catch {
			setTimeout(attempt, 100);
		}
	};
	attempt();
	return promise;
}

function releaseDb(key: string): void {
	try {
		db().run('DELETE FROM locks WHERE name = ?', [key]);
	} catch (error) {
		// Не глушим: зависшая строка заблокирует будущие деплои, пусть ошибка видна в логах.
		console.error(`locks: не удалось снять блокировку ${key}:`, error);
	}
}

/**
 * Очередь по ключу: run стартует после завершения предыдущего (любым исходом).
 * Сериализует и внутри процесса, и между воркерами шлюза (SQLite-таблица locks).
 */
export function withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
	const previous = locks.get(key) ?? Promise.resolve();
	const execute = async (): Promise<T> => {
		await acquireDb(key);
		try {
			return await run();
		} finally {
			releaseDb(key);
		}
	};
	const current = previous.then(execute, execute);
	const settled = current.then(
		() => undefined,
		() => undefined,
	);
	locks.set(key, settled);
	settled.then(() => {
		if (locks.get(key) === settled) {
			locks.delete(key);
		}
	});
	return current;
}
