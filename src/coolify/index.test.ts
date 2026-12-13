import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { JsonValue } from '@/json_value.ts';
import { createCoolify, CoolifyError, describeBody, type CoolifyApi } from './index.ts';

type RecordedRequest = { method: string; path: string; authorization: string | null; body: JsonValue };

const reply = (status: number, body: string | JsonValue) =>
	new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

const requests: RecordedRequest[] = [];
const answers = {
	version: '4.7.10',
	deployStatus: 200,
	deployBody: { deployments: [{ message: 'queued', resource_uuid: 'app-1', deployment_uuid: 'dep-1' }] } as JsonValue,
};

let api: CoolifyApi;
let server: ReturnType<typeof Bun.serve>;

beforeAll(() => {
	server = Bun.serve({
		port: 0,
		async fetch(request) {
			const url = new URL(request.url);
			const text = await request.text();
			requests.push({
				method: request.method,
				path: url.pathname + url.search,
				authorization: request.headers.get('authorization'),
				body: text === '' ? null : JSON.parse(text),
			});
			if (url.pathname === '/api/v1/version') {
				return reply(200, answers.version);
			}
			if (url.pathname === '/api/v1/deploy') {
				return reply(answers.deployStatus, answers.deployBody);
			}
			if (url.pathname === '/api/v1/applications/app-1/logs') {
				return reply(200, { logs: 'boot ok' });
			}
			if (url.pathname === '/api/v1/applications/app-1/envs/bulk') {
				return reply(201, []);
			}
			if (url.pathname === '/api/v1/applications/app-1') {
				return reply(409, { message: 'Domain conflicts detected.', conflicts: [{ fqdn: 'other.sky-public.ru' }] });
			}
			return reply(404, { message: 'Not found.' });
		},
	});
	api = createCoolify(`http://127.0.0.1:${server.port}`, 'token');
});

afterAll(() => server.stop(true));

beforeEach(() => {
	requests.length = 0;
	answers.version = '4.7.10';
	answers.deployStatus = 200;
	answers.deployBody = { deployments: [{ message: 'queued', resource_uuid: 'app-1', deployment_uuid: 'dep-1' }] };
});

describe('createCoolify', () => {
	test('version() reads a plain-text body and sends the token', async () => {
		expect(await api.version()).toBe('4.7.10');
		expect(requests[0]).toMatchObject({ method: 'GET', path: '/api/v1/version', authorization: 'Bearer token' });
	});

	test('deploy() extracts deployment_uuid and posts the resource uuid', async () => {
		expect(await api.deploy('app-1')).toBe('dep-1');
		expect(requests[0]).toEqual({ method: 'POST', path: '/api/v1/deploy', authorization: 'Bearer token', body: { uuid: 'app-1' } });
	});

	test('deploy() without deployment_uuid is a CoolifyError with the message', async () => {
		answers.deployBody = { deployments: [{ message: 'Deployment already queued.' }] };
		await expect(api.deploy('app-1')).rejects.toThrow('Deployment already queued.');
	});

	test('bulkEnvs() posts the data array, logs() passes the line count', async () => {
		await api.bulkEnvs('app-1', [{ key: 'A', value: '1', is_preview: false }]);
		expect(requests[0]).toMatchObject({
			method: 'PATCH',
			path: '/api/v1/applications/app-1/envs/bulk',
			body: { data: [{ key: 'A', value: '1', is_preview: false }] },
		});

		expect(await api.logs('app-1', 80)).toEqual({ logs: 'boot ok' });
		expect(requests[1]?.path).toBe('/api/v1/applications/app-1/logs?lines=80');
	});

	test('409 keeps the body: conflicts are visible through describeBody', async () => {
		let caught: Error | null = null;
		try {
			await api.patchApp('app-1', { domains: 'https://x.sky-public.ru' });
		} catch (error) {
			caught = error instanceof Error ? error : new Error(String(error));
		}
		expect(caught).toBeInstanceOf(CoolifyError);
		if (!(caught instanceof CoolifyError)) {
			throw new Error('expected CoolifyError');
		}
		expect(caught).toMatchObject({ status: 409, body: { conflicts: [{ fqdn: 'other.sky-public.ru' }] } });
		expect(describeBody(caught.body)).toContain('Domain conflicts detected.');
	});

	test('unreachable Coolify is a CoolifyError with status 0', async () => {
		const offline = createCoolify('http://127.0.0.1:1', 'token');
		await expect(offline.version()).rejects.toBeInstanceOf(CoolifyError);
	});
});
