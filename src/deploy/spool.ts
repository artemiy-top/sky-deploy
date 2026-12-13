import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TooLargeError } from '@/docker/index.ts';

const FLUSH_EVERY_BYTES = 8 * 1024 * 1024;

export class SpoolError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'SpoolError';
	}
}

/**
 * Сливает архив из запроса во временный файл. Тело читается сразу, не дожидаясь
 * блокировки образа: иначе параллельные workflow монорепо держат соединение без
 * данных и попадают под idleTimeout сервера.
 *
 * Возвращает путь к файлу; при любой ошибке файл удаляется.
 */
export async function spoolArchive(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
	const path = join(tmpdir(), `sky-deploy-${crypto.randomUUID()}.tar`);
	const sink = Bun.file(path).writer();
	let bytes = 0;
	let pending = 0;
	try {
		for await (const chunk of body) {
			bytes += chunk.length;
			if (bytes > maxBytes) {
				throw new TooLargeError(maxBytes);
			}
			sink.write(chunk);
			pending += chunk.length;
			if (pending >= FLUSH_EVERY_BYTES) {
				await sink.flush();
				pending = 0;
			}
		}
		await sink.end();
		return path;
	} catch (error) {
		try {
			await sink.end();
		} catch {
			// сбой записи уже ведёт к удалению файла
		}
		await rm(path, { force: true });
		throw error;
	}
}
