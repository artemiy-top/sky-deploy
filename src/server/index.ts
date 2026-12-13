import { statfs } from 'node:fs/promises';
import { ConfigError, loadConfig, type Config, type Env } from '@/config/index.ts';
import { createCoolify, type CoolifyApi } from '@/coolify/index.ts';
import { createDocker, type Docker } from '@/docker/index.ts';
import type { JsonValue } from '@/json_value.ts';
import { LOGIN_RE, hashKey, newKey } from '@/naming/index.ts';
import { StateError, Store, type Student } from '@/state/index.ts';
import { handleDeploy } from './deploy_route.ts';
import { appView, bearer, json, methodNotAllowed, sameSecret } from './reply.ts';

export type RunningServer = { port: number; stop(): void };

export type ServerOptions = {
	/** 0 — свободный порт (тесты). */
	port?: number;
	config: Config;
	store: Store;
	/** Без них доступны только маршруты, которым не нужны Docker и Coolify. */
	coolify?: CoolifyApi;
	docker?: Docker;
};

const UNAUTHORIZED_STUDENT = 'Нужен действующий ключ студента: Authorization: Bearer DEPLOY_KEY.';
const UNAUTHORIZED_ADMIN = 'Нужен ключ администратора шлюза (Authorization: Bearer SKY_ADMIN_TOKEN).';

/** Публичная поверхность шлюза: /healthz, /v1/deploy, /v1/apps и admin-маршруты. */
export function startServer(options: ServerOptions): RunningServer {
	const { config, store } = options;

	function studentAuth(request: Request): Student | Response {
		const key = bearer(request);
		const student = key === null ? null : store.studentByKey(hashKey(key));
		if (student === null || student.revokedAt !== undefined) {
			return json(401, { error: 'unauthorized', message: UNAUTHORIZED_STUDENT });
		}
		return student;
	}

	function adminAuth(request: Request): true | Response {
		if (sameSecret(bearer(request), config.adminToken)) {
			return true;
		}
		return json(401, { error: 'unauthorized', message: UNAUTHORIZED_ADMIN });
	}

	async function addStudent(request: Request): Promise<Response> {
		const body: JsonValue = await request.json().catch(() => null);
		const login = typeof body === 'object' && body !== null && !Array.isArray(body) && typeof body.login === 'string' ? body.login : '';
		const name = typeof body === 'object' && body !== null && !Array.isArray(body) && typeof body.name === 'string' ? body.name.trim() : '';
		if (!LOGIN_RE.test(login) || name === '') {
			return json(422, {
				error: 'invalid_login',
				message: 'login: 2–32 символа [a-z0-9-], по краям буква или цифра; name — непустая строка',
			});
		}
		if (store.student(login) !== null) {
			return json(422, { error: 'login_taken', message: `Логин ${login} уже занят` });
		}
		const key = newKey(); // показывается один раз, в состоянии остаётся только хеш
		store.addStudent({ login, name, keyHash: hashKey(key), createdAt: new Date().toISOString() });
		return json(201, { login, name, key });
	}

	async function route(request: Request): Promise<Response> {
		const path = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
		const method = request.method;

		if (path === '/healthz') {
			return method === 'GET' || method === 'HEAD' ? json(200, { ok: true }) : methodNotAllowed(method, 'GET');
		}
		if (path === '/v1/deploy') {
			if (method !== 'POST') {
				return methodNotAllowed(method, 'POST');
			}
			const auth = studentAuth(request);
			if (auth instanceof Response) {
				return auth;
			}
			return handleDeploy(request, {
				config,
				store,
				coolify: options.coolify,
				docker: options.docker,
				student: auth,
			});
		}
		if (path === '/v1/apps') {
			if (method !== 'GET') {
				return methodNotAllowed(method, 'GET');
			}
			const auth = studentAuth(request);
			if (auth instanceof Response) {
				return auth;
			}
			return json(
				200,
				store.apps.filter((app) => app.login === auth.login).map((app) => appView(app, config)),
			);
		}

		if (!path.startsWith('/v1/admin/')) {
			return json(404, { error: 'not_found', message: `Нет маршрута ${path}` });
		}
		const admin = adminAuth(request);
		if (admin instanceof Response) {
			return admin;
		}

		if (path === '/v1/admin/students') {
			if (method === 'GET') {
				return json(
					200,
					store.students.map(({ login, name, createdAt, revokedAt }) => ({ login, name, createdAt, revokedAt: revokedAt ?? null })),
				);
			}
			if (method === 'POST') {
				return addStudent(request);
			}
			return methodNotAllowed(method, 'GET', 'POST');
		}
		const revoke = /^\/v1\/admin\/students\/([^/]+)$/.exec(path);
		if (revoke !== null) {
			if (method !== 'DELETE') {
				return methodNotAllowed(method, 'DELETE');
			}
			const login = decodeURIComponent(revoke[1]);
			const revokedAt = new Date().toISOString();
			return store.revokeStudent(login, revokedAt)
				? json(200, { login, revokedAt })
				: json(404, { error: 'not_found', message: `Студент ${login} не найден` });
		}
		if (path === '/v1/admin/apps') {
			if (method !== 'GET') {
				return methodNotAllowed(method, 'GET');
			}
			return json(200, store.apps.map((app) => ({ login: app.login, ...appView(app, config) })));
		}
		if (path === '/v1/admin/system') {
			if (method !== 'GET') {
				return methodNotAllowed(method, 'GET');
			}
			const stats = await statfs('/');
			const blockSize = Number(stats.bsize);
			const totalBytes = Number(stats.blocks) * blockSize;
			const freeBytes = Number(stats.bavail) * blockSize;
			// Без доступа к Docker (тесты) — только файловая система контейнера (overlay на диске сервера).
			const docker = options.docker === undefined ? null : await options.docker.diskUsage().catch(() => null);
			return json(200, {
				disk: { path: '/', total_bytes: totalBytes, free_bytes: freeBytes, used_bytes: totalBytes - freeBytes },
				docker,
			});
		}
		if (path === '/v1/admin/gate/redeploy') {
			if (method !== 'POST') {
				return methodNotAllowed(method, 'POST');
			}
			if (config.gateAppUuid === undefined || options.coolify === undefined) {
				return json(500, { error: 'not_configured', message: 'SKY_GATE_APP_UUID не задан — выполните bun cli.ts init' });
			}
			try {
				await options.coolify.deploy(config.gateAppUuid);
				return json(202, { status: 'queued' });
			} catch (error) {
				return json(502, { error: 'coolify', message: error instanceof Error ? error.message : String(error) });
			}
		}
		return json(404, { error: 'not_found', message: `Нет маршрута ${path}` });
	}

	const server = Bun.serve({
		port: options.port ?? 3000,
		// Bun по умолчанию режет тело запроса на 128 МиБ (413); архивы бывают больше.
		maxRequestBodySize: 256 * 1024 * 1024,
		// Деплой идёт минутами, а uWS считает idle только по входящим данным: ping-и его не сбрасывают
		// (проверено), и при 60 с соединение рвётся посередине ответа. Время жизни ограничивают
		// SKY_DEPLOY_TIMEOUT_SEC, SKY_PROBE_TIMEOUT_SEC и таймаут клиента.
		idleTimeout: 0,
		fetch: async (request) => {
			try {
				return await route(request);
			} catch (error) {
				console.error(error);
				return json(500, { error: 'internal', message: error instanceof Error ? error.message : String(error) });
			}
		},
	});
	return { port: server.port ?? 0, stop: () => server.stop(true) };
}

/** Точка входа: читает конфиг и состояние, поднимает сервер. Код возврата ≠ 0 — сервер не запущен. */
export function main(env: Env = process.env): number {
	let config: Config;
	let store: Store;
	try {
		config = loadConfig(env);
		store = Store.load(config.stateFile);
	} catch (error) {
		if (error instanceof ConfigError || error instanceof StateError) {
			console.error(`${error.name}: ${error.message}`);
			return 1;
		}
		throw error;
	}
	const server = startServer({
		port: Number(env.PORT ?? 3000) || 3000,
		config,
		store,
		coolify: createCoolify(config.coolifyUrl, config.coolifyToken),
		docker: createDocker(config.dockerSocket),
	});
	console.log(`sky-deploy слушает порт ${server.port}; состояние: ${config.stateFile}`);
	return 0;
}

if (import.meta.main) {
	const code = main(process.env);
	if (code !== 0) {
		process.exit(code);
	}
}