import http from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonValue } from '@/json_value.ts';
import { createDocker, DockerError, TooLargeError, type Docker } from './index.ts';

const LOADED = 'deploy-app:abc1234';
/** ref → ключи Config.ExposedPorts */
const images = new Map<string, string[]>();
const calls: string[] = [];
let loadBytes = 0;
let failLoad = false;
let dir = '';
let docker: Docker;

// Поддельный Docker Engine на unix-сокете: те же маршруты, что вызывает клиент.
beforeAll(async () => {
	dir = mkdtempSync(join(tmpdir(), 'sky-docker-'));
	const socketPath = join(dir, 'engine.sock');
	const engine = http.createServer((request, response) => {
		const url = new URL(request.url ?? '/', 'http://engine');
		const path = decodeURIComponent(url.pathname);
		const send = (status: number, body: string) => {
			response.writeHead(status, { 'Content-Type': 'application/json' });
			response.end(body);
		};
		request.on('error', () => undefined);
		calls.push(`${request.method} ${path}${url.search}`);

		if (request.method === 'POST' && path === '/images/load') {
			let bytes = 0;
			request.on('data', (chunk: Buffer) => {
				bytes += chunk.length;
			});
			request.on('end', () => {
				loadBytes = bytes;
				if (failLoad) {
					send(500, JSON.stringify({ message: 'disk full' }));
					return;
				}
				images.set(LOADED, ['3000/tcp']);
				send(200, `${JSON.stringify({ stream: 'Loading layer\n' })}\n${JSON.stringify({ stream: `Loaded image: ${LOADED}\n` })}\n`);
			});
			return;
		}
		const ref = path.slice('/images/'.length);
		if (request.method === 'GET' && path === '/images/json') {
			const filters: JsonValue = JSON.parse(url.searchParams.get('filters') ?? '{}');
			const reference =
				filters !== null && typeof filters === 'object' && 'reference' in filters && Array.isArray(filters.reference)
					? String(filters.reference[0] ?? '')
					: '';
			return send(
				200,
				JSON.stringify([...images.keys()].filter((key) => key.startsWith(`${reference}:`)).map((key) => ({ RepoTags: [key] }))),
			);
		}
		if (request.method === 'GET' && path.endsWith('/json')) {
			const name = ref.slice(0, -'/json'.length);
			const ports = images.get(name);
			return ports
				? send(200, JSON.stringify({ Id: `sha256:${name}`, Config: { ExposedPorts: Object.fromEntries(ports.map((port) => [port, {}])) } }))
				: send(404, JSON.stringify({ message: `No such image: ${name}` }));
		}
		if (request.method === 'POST' && path.endsWith('/tag')) {
			const ports = images.get(ref.slice(0, -'/tag'.length));
			if (!ports) {
				return send(404, JSON.stringify({ message: 'No such image' }));
			}
			images.set(`${url.searchParams.get('repo')}:${url.searchParams.get('tag')}`, ports);
			return send(201, '');
		}
		if (request.method === 'DELETE') {
			return images.delete(ref) ? send(200, '[]') : send(404, JSON.stringify({ message: `No such image: ${ref}` }));
		}
		return send(404, '{}');
	});
	await new Promise<void>((resolve) => engine.listen(socketPath, resolve));
	docker = createDocker(socketPath);
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeEach(() => {
	images.clear();
	calls.length = 0;
	loadBytes = 0;
	failLoad = false;
});

const archive = (bytes: number) => new Blob([new Uint8Array(bytes)]).stream();

describe('createDocker', () => {
	test('load streams the archive to the engine and returns its last status', async () => {
		expect(await docker.load(archive(300_000), 1_000_000)).toBe(`Loaded image: ${LOADED}`);
		expect(loadBytes).toBe(300_000);
		expect(await docker.inspect(LOADED)).toEqual({ id: `sha256:${LOADED}`, exposedPorts: [3000] });
		expect(calls[0]).toBe('POST /images/load?quiet=1');
	});

	test('load aborts with TooLargeError above the limit', async () => {
		await expect(docker.load(archive(5_000), 1_000)).rejects.toBeInstanceOf(TooLargeError);
	});

	test('engine failures surface as DockerError with the engine message', async () => {
		failLoad = true;
		await expect(docker.load(archive(10), 1_000)).rejects.toThrow('disk full');
	});

	test('inspect: missing image is null, every EXPOSE port is listed once', async () => {
		expect(await docker.inspect('deploy-app:none')).toBeNull();
		images.set('multi:1', ['80/tcp', '443/tcp', '8080/udp', '80/tcp']);
		expect((await docker.inspect('multi:1'))?.exposedPorts).toEqual([80, 443, 8080]);
	});

	test('tag, tags and remove share one reference namespace', async () => {
		images.set(LOADED, ['3000/tcp']);
		await docker.tag(LOADED, 'sample/demo-app', 'abc1234');
		expect(calls.at(-1)).toBe('POST /images/deploy-app:abc1234/tag?repo=sample%2Fdemo-app&tag=abc1234');
		expect(await docker.tags('sample/demo-app')).toEqual(['sample/demo-app:abc1234']);
		expect(await docker.inspect('sample/demo-app:abc1234')).not.toBeNull();

		await docker.remove('sample/demo-app:abc1234');
		expect(await docker.tags('sample/demo-app')).toEqual([]);
		await expect(docker.remove('sample/demo-app:abc1234')).resolves.toBeUndefined();
		await expect(docker.tag('nope:1', 'a', 'b')).rejects.toBeInstanceOf(DockerError);
	});
});