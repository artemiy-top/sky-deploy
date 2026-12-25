import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '@/config/index.ts';
import type { JsonValue } from '@/json_value.ts';
import { hashKey } from '@/naming/index.ts';
import { Store } from '@/state/index.ts';
import { startServer, type RunningServer } from './index.ts';

const ADMIN_TOKEN = 'admin-secret';
const BASE = {
	SKY_COOLIFY_URL: 'https://coolify.test',
	SKY_COOLIFY_TOKEN: 'token',
	SKY_SERVER_UUID: 'srv',
	SKY_PROJECT_UUID: 'prj',
	SKY_ADMIN_TOKEN: ADMIN_TOKEN,
	SKY_BASE_DOMAIN: 'sky-public.ru',
	SKY_PUBLIC_URL: 'https://deploy.sky-public.ru',
};

let server: RunningServer;
let origin: string;
let dir: string;
let stateFile: string;
let store: Store;

// Сервер без Docker и Coolify: проверяемые маршруты к ним не обращаются, моки не нужны.
beforeAll(() => {
	dir = mkdtempSync(join(tmpdir(), 'sky-server-'));
	stateFile = join(dir, 'state.json');
	const config = loadConfig({ ...BASE, SKY_STATE_FILE: stateFile });
	store = Store.load(stateFile);
	server = startServer({ port: 0, config, store });
	origin = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
	server.stop();
	rmSync(dir, { recursive: true, force: true });
});

const admin = (method: string, path: string, body?: JsonValue) =>
	fetch(origin + path, {
		method,
		headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' },
		body: body === undefined ? undefined : JSON.stringify(body),
	});

const deploy = (key: string | null, spec: string) =>
	fetch(`${origin}/v1/deploy`, {
		method: 'POST',
		headers: key === null ? { 'X-Deploy-Spec': spec } : { Authorization: `Bearer ${key}`, 'X-Deploy-Spec': spec },
	});

describe('gateway HTTP surface', () => {
	let studentKey = '';

	test('healthz', async () => {
		const response = await fetch(`${origin}/healthz`);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ ok: true });
	});

	test('unknown path is 404 JSON, wrong method is 405 with Allow', async () => {
		const missing = await fetch(`${origin}/nope`);
		expect(missing.status).toBe(404);
		expect(missing.headers.get('content-type')).toBe('application/json');
		expect(await missing.json()).toMatchObject({ error: 'not_found' });

		const wrong = await fetch(`${origin}/healthz`, { method: 'POST' });
		expect(wrong.status).toBe(405);
		expect(wrong.headers.get('allow')).toBe('GET');
	});

	test('deploy without a key is 401', async () => {
		const response = await deploy(null, '{"sha":"deadbeef","repo":"a/b"}');
		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({ error: 'unauthorized' });
	});

	test('admin routes reject no key and a wrong key', async () => {
		expect((await fetch(`${origin}/v1/admin/students`)).status).toBe(401);
		const wrong = await fetch(`${origin}/v1/admin/students`, { headers: { Authorization: 'Bearer nope' } });
		expect(wrong.status).toBe(401);
		expect((await fetch(`${origin}/v1/admin/gate/redeploy`, { method: 'POST' })).status).toBe(401);
		expect((await fetch(`${origin}/v1/admin/apps/ensure-postgres`, { method: 'POST' })).status).toBe(401);
		expect((await fetch(`${origin}/v1/admin/system`)).status).toBe(401);
	});

	test('system: disk capacity for the admin', async () => {
		const response = await admin('GET', '/v1/admin/system');
		expect(response.status).toBe(200);
		const body: JsonValue = await response.json();
		expect(body).toMatchObject({ disk: { path: '/' }, docker: null });
		if (body === null || typeof body !== 'object' || Array.isArray(body)) {
			throw new Error('expected an object');
		}
		const disk = body.disk;
		if (disk === null || typeof disk !== 'object' || Array.isArray(disk)) {
			throw new Error('expected a disk object');
		}
		expect(Number(disk.total_bytes)).toBeGreaterThan(0);
		expect(Number(disk.free_bytes)).toBeGreaterThan(0);
	});

	test('student add: 201 with a one-time key, stored only as a hash', async () => {
		const response = await admin('POST', '/v1/admin/students', { login: 'sample', name: 'Demo (e2e)' });
		expect(response.status).toBe(201);
		const created: JsonValue = await response.json();
		expect(created).toMatchObject({ login: 'sample', name: 'Demo (e2e)' });
		if (created === null || typeof created !== 'object' || Array.isArray(created) || typeof created.key !== 'string') {
			throw new Error('expected {login, name, key}');
		}
		studentKey = created.key;
		expect(studentKey).toMatch(/^sky_[0-9a-f]{40}$/);

		const saved = readFileSync(stateFile, 'utf8');
		expect(saved).not.toContain(studentKey);
		expect(saved).toContain(hashKey(studentKey));
		expect(statSync(stateFile).mode & 0o777).toBe(0o600);

		expect((await admin('POST', '/v1/admin/students', { login: 'sample', name: 'Again' })).status).toBe(422);
		expect((await admin('POST', '/v1/admin/students', { login: 'Bad_Login', name: 'x' })).status).toBe(422);
		expect((await admin('POST', '/v1/admin/students', { login: 'bob', name: '' })).status).toBe(422);
	});

	test('student key rotate: new key works, old key is rejected', async () => {
		expect((await admin('GET', '/v1/admin/students/sample/key')).status).toBe(405);
		expect((await admin('POST', '/v1/admin/students/nobody/key')).status).toBe(404);

		const rotated = await admin('POST', '/v1/admin/students/sample/key');
		expect(rotated.status).toBe(201);
		const body = await rotated.json();
		if (body === null || typeof body !== 'object' || Array.isArray(body) || typeof body.key !== 'string') {
			throw new Error('expected {login, key}');
		}
		expect(body).toMatchObject({ login: 'sample' });
		expect(body.key).toMatch(/^sky_[0-9a-f]{40}$/);
		expect(body.key).not.toBe(studentKey);

		expect((await fetch(`${origin}/v1/apps`, { headers: { Authorization: `Bearer ${body.key}` } })).status).toBe(200);
		expect((await fetch(`${origin}/v1/apps`, { headers: { Authorization: `Bearer ${studentKey}` } })).status).toBe(401);
		expect(readFileSync(stateFile, 'utf8')).not.toContain(body.key);
		studentKey = body.key;
	});

	test('student key does not open admin routes and admin key does not open student routes', async () => {
		const asStudent = await fetch(`${origin}/v1/admin/students`, {
			method: 'POST',
			headers: { Authorization: `Bearer ${studentKey}`, 'Content-Type': 'application/json' },
			body: JSON.stringify({ login: 'eve', name: 'Eve' }),
		});
		expect(asStudent.status).toBe(401);

		const asAdmin = await fetch(`${origin}/v1/apps`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } });
		expect(asAdmin.status).toBe(401);
		expect((await fetch(`${origin}/v1/apps`, { headers: { Authorization: `Bearer ${studentKey}` } })).status).toBe(200);
	});

	test('invalid spec is answered before the body is read', async () => {
		// Тело отдаёт один чанк и не заканчивается: ответ должен прийти, не дожидаясь тела.
		// Таймаут — только страховка от зависания теста при регрессии.
		let finishBody = () => undefined;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new Uint8Array(16));
				finishBody = () => {
					try {
						controller.close();
					} catch {
						// Bun уже закрыл поток после ответа — это и есть ожидаемый исход
					}
				};
			},
		});
		try {
			const response = await fetch(`${origin}/v1/deploy`, {
				method: 'POST',
				headers: { Authorization: `Bearer ${studentKey}`, 'X-Deploy-Spec': '{"sha":"x"}' },
				body,
				signal: AbortSignal.timeout(5_000),
			});
			expect(response.status).toBe(422);
			expect(response.headers.get('content-type')).toBe('application/json');
			expect(await response.json()).toEqual({
				error: 'invalid_spec',
				message: 'sha должен быть hex-хешем коммита (7–40 символов)',
			});
		} finally {
			finishBody();
		}

		for (const [spec, message] of [
			['', 'X-Deploy-Spec должен быть JSON-объектом {sha, repo, …}'],
			['not json', 'X-Deploy-Spec должен быть JSON-объектом {sha, repo, …}'],
			['{"sha":"deadbeef","repo":"a b/c"}', 'repo должен быть вида owner/name'],
		] as const) {
			const response = await deploy(studentKey, spec);
			expect(response.status).toBe(422);
			expect(await response.json()).toMatchObject({ error: 'invalid_spec', message });
		}
	});

	test('a domain held by another student is 409 with the owner, as plain JSON', async () => {
		store.ensureApp('other/x/y/sky-demo-bun', { login: 'other', repo: 'x/y', slug: 'sky-demo-bun' });

		const response = await deploy(studentKey, '{"sha":"deadbeef","repo":"artemiy-top/second","domain":"sky-demo-bun"}');
		expect(response.status).toBe(409);
		expect(response.headers.get('content-type')).toBe('application/json');
		expect(await response.json()).toEqual({
			error: 'domain_taken',
			message: 'Домен sky-demo-bun.sky-public.ru занят приложением other/sky-demo-bun',
			owner: 'other/sky-demo-bun',
			domain: 'sky-demo-bun.sky-public.ru',
		});
	});

	test('valid spec without an archive body is 422', async () => {
		const response = await deploy(studentKey, '{"sha":"deadbeef","repo":"artemiy-top/second"}');
		expect(response.status).toBe(422);
		expect(await response.json()).toMatchObject({ error: 'invalid_spec', message: 'Нет тела запроса — нужен архив docker save' });
	});

	test('student list and revoke: a revoked key is 401', async () => {
		const listed = await admin('GET', '/v1/admin/students');
		expect(listed.status).toBe(200);
		expect(await listed.json()).toEqual([{ login: 'sample', name: 'Demo (e2e)', createdAt: expect.any(String), revokedAt: null }]);

		expect((await admin('DELETE', '/v1/admin/students/sample')).status).toBe(200);
		expect((await admin('DELETE', '/v1/admin/students/nobody')).status).toBe(404);

		expect((await deploy(studentKey, '{"sha":"deadbeef","repo":"artemiy-top/second"}')).status).toBe(401);
		expect((await fetch(`${origin}/v1/apps`, { headers: { Authorization: `Bearer ${studentKey}` } })).status).toBe(401);

		expect(await (await admin('GET', '/v1/admin/students')).json()).toMatchObject([
			{ login: 'sample', revokedAt: expect.any(String) },
		]);
		expect(readFileSync(stateFile, 'utf8')).not.toContain(studentKey);
	});

	test('apps and gate redeploy', async () => {
		expect(await (await admin('GET', '/v1/admin/apps')).json()).toEqual([
			{
				login: 'other',
				repo: 'x/y',
				name: 'sky-demo-bun',
				domain: 'sky-demo-bun.sky-public.ru',
				image: null,
				port: null,
				postgres: false,
				database: null,
				lastDeployedAt: null,
			},
		]);

		const wrongMethod = await admin('GET', '/v1/admin/apps/ensure-postgres');
		expect(wrongMethod.status).toBe(405);
		expect(wrongMethod.headers.get('allow')).toBe('POST');
		expect(await (await admin('POST', '/v1/admin/apps/ensure-postgres')).json()).toMatchObject({ error: 'unavailable' });

		const gate = await admin('POST', '/v1/admin/gate/redeploy');
		expect(gate.status).toBe(500);
		expect(await gate.json()).toMatchObject({ error: 'not_configured' });
	});
});