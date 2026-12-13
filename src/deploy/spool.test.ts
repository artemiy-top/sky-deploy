import { afterAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { TooLargeError } from '@/docker/index.ts';
import { spoolArchive } from './spool.ts';

const spooled: string[] = [];

afterAll(() => {
	for (const path of spooled) {
		rmSync(path, { force: true });
	}
});

function bodyOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (const chunk of chunks) {
				controller.enqueue(chunk);
			}
			controller.close();
		},
	});
}

describe('spoolArchive', () => {
	test('copies every chunk to a temp file', async () => {
		const path = await spoolArchive(bodyOf(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5])), 1_024);
		spooled.push(path);
		expect(path.startsWith(tmpdir())).toBe(true);
		expect([...readFileSync(path)]).toEqual([1, 2, 3, 4, 5]);
	});

	test('empty body makes an empty file', async () => {
		const path = await spoolArchive(bodyOf(), 1_024);
		spooled.push(path);
		expect(readFileSync(path).length).toBe(0);
	});

	test('above the limit throws TooLargeError and leaves no file', async () => {
		const before = new Set(readdirSync(tmpdir()).filter((name) => name.startsWith('sky-deploy-')));
		await expect(spoolArchive(bodyOf(new Uint8Array(2_048)), 1_024)).rejects.toBeInstanceOf(TooLargeError);
		const after = readdirSync(tmpdir()).filter((name) => name.startsWith('sky-deploy-') && !before.has(name));
		expect(after).toEqual([]);
	});
});
