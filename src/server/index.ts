import { statfs } from 'node:fs/promises';
import { ConfigError, loadConfig, type Config, type Env } from '@/config/index.ts';
import { createCoolify, type CoolifyApi } from '@/coolify/index.ts';
import { createDocker, type Docker } from '@/docker/index.ts';
import { syncPostgresRoutes } from '@/deploy/pg_routes.ts';
import { ensureAllPostgres } from '@/deploy/database.ts';
import { Elysia } from 'elysia';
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
	/** SO_REUSEPORT: несколько воркеров слушают один порт (Linux). */
	reusePort?: boolean;
};

const UNAUTHORIZED_STUDENT = 'Нужен действующий ключ студента: Authorization: Bearer DEPLOY_KEY.';
const UNAUTHORIZED_ADMIN = 'Нужен ключ администратора шлюза (Authorization: Bearer SKY_ADMIN_TOKEN).';

function pathOf(request: Request): string {
	return new URL(request.url).pathname.replace(/\/+$/, '') || '/';
}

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

	async function systemInfo(): Promise<Response> {
		const stats = await statfs('/');
		const blockSize = Number(stats.bsize);
		const totalBytes = Number(stats.blocks) * blockSize;
		const freeBytes = Number(stats.bavail) * blockSize;
		// Без доступа к Docker (тесты) — только файловая система контейнера (overlay на диске).
		const docker = options.docker === undefined ? null : await options.docker.diskUsage().catch(() => null);
		return json(200, {
			disk: { path: '/', total_bytes: totalBytes, free_bytes: freeBytes, used_bytes: totalBytes - freeBytes },
			docker,
		});
	}

	const app = new Elysia()
		.all('/healthz', ({ request }) => {
			const method = request.method;
			return method === 'GET' || method === 'HEAD'
				? json(200, { ok: true })
				: methodNotAllowed(method, 'GET');
		})
		.all('/v1/deploy', ({ request }) => {
			if (request.method !== 'POST') {
				return methodNotAllowed(request.method, 'POST');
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
		})
		.all('/v1/apps', ({ request }) => {
			if (request.method !== 'GET') {
				return methodNotAllowed(request.method, 'GET');
			}
			const auth = studentAuth(request);
			if (auth instanceof Response) {
				return auth;
			}
			return json(
				200,
				store.apps.filter((app) => app.login === auth.login).map((app) => appView(app, config)),
			);
		})
		.all('/v1/admin/students', ({ request }) => {
			const denied = adminAuth(request);
			if (denied instanceof Response) {
				return denied;
			}
			if (request.method === 'GET') {
				return json(
					200,
					store.students.map(({ login, name, createdAt, revokedAt }) => ({ login, name, createdAt, revokedAt: revokedAt ?? null })),
				);
			}
			if (request.method === 'POST') {
				return addStudent(request);
			}
			return methodNotAllowed(request.method, 'GET', 'POST');
		})
		.delete('/v1/admin/students/:login', ({ params, request }) => {
			const denied = adminAuth(request);
			if (denied instanceof Response) {
				return denied;
			}
			const login = decodeURIComponent(params.login);
			const revokedAt = new Date().toISOString();
			return store.revokeStudent(login, revokedAt)
				? json(200, { login, revokedAt })
				: json(404, { error: 'not_found', message: `Студент ${login} не найден` });
		})
		.all('/v1/admin/students/:login/key', ({ params, request }) => {
			const denied = adminAuth(request);
			if (denied instanceof Response) {
				return denied;
			}
			if (request.method !== 'POST') {
				return methodNotAllowed(request.method, 'POST');
			}
			const login = decodeURIComponent(params.login);
			const key = newKey();
			return store.rotateStudentKey(login, hashKey(key))
				? json(201, { login, key })
				: json(404, { error: 'not_found', message: `Студент ${login} не найден` });
		})
		.all('/v1/admin/apps', ({ request }) => {
			const denied = adminAuth(request);
			if (denied instanceof Response) {
				return denied;
			}
			if (request.method !== 'GET') {
				return methodNotAllowed(request.method, 'GET');
			}
			return json(200, store.apps.map((app) => ({ login: app.login, ...appView(app, config) })));
		})
		.all('/v1/admin/apps/transfer', async ({ request }) => {
			const denied = adminAuth(request);
			if (denied instanceof Response) {
				return denied;
			}
			if (request.method !== 'POST') {
				return methodNotAllowed(request.method, 'POST');
			}
			const raw: JsonValue = await request.json().catch(() => null);
			const source = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? raw : {};
			const read = (key: string): string => {
				const value = Object.entries(source).find(([name]) => name === key)?.[1];
				return typeof value === 'string' ? value.trim() : '';
			};
			const login = read('login');
			const repo = read('repo');
			const slug = read('name');
			const toLogin = read('toLogin');
			if (login === '' || repo === '' || slug === '' || toLogin === '') {
				return json(422, { error: 'invalid_request', message: 'Нужны поля login, repo, name, toLogin' });
			}
			if (store.student(toLogin) === null) {
				return json(404, { error: 'not_found', message: `Студент ${toLogin} не найден` });
			}
			const fromKey = `${login}/${repo.toLowerCase()}/${slug}`;
			const toKey = `${toLogin}/${repo.toLowerCase()}/${slug}`;
			return store.transferApp(login, repo, slug, toLogin)
				? json(200, { from: fromKey, to: toKey })
				: json(409, { error: 'conflict', message: `Нет приложения ${fromKey} или ${toKey} уже занят` });
		})
		.all('/v1/admin/apps/ensure-postgres', async ({ request }) => {
			const denied = adminAuth(request);
			if (denied instanceof Response) {
				return denied;
			}
			if (request.method !== 'POST') {
				return methodNotAllowed(request.method, 'POST');
			}
			if (options.coolify === undefined || options.docker === undefined) {
				return json(503, { error: 'unavailable', message: 'Шлюз запущен без доступа к Docker и Coolify' });
			}
			try {
				return json(200, await ensureAllPostgres(options.coolify, config, store, options.docker));
			} catch (error) {
				return json(502, { error: 'coolify', message: error instanceof Error ? error.message : String(error) });
			}
		})
		.all('/v1/admin/gate/redeploy', async ({ request }) => {
			const denied = adminAuth(request);
			if (denied instanceof Response) {
				return denied;
			}
			if (request.method !== 'POST') {
				return methodNotAllowed(request.method, 'POST');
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
		})
		.all('/v1/admin/system', async ({ request }) => {
			const denied = adminAuth(request);
			if (denied instanceof Response) {
				return denied;
			}
			if (request.method !== 'GET') {
				return methodNotAllowed(request.method, 'GET');
			}
			return systemInfo();
		})
		.all('/v1/admin/*', ({ request }) => {
			const denied = adminAuth(request);
			if (denied instanceof Response) {
				return denied;
			}
			return json(404, { error: 'not_found', message: `Нет маршрута ${pathOf(request)}` });
		})
		.all('*', ({ request }) => json(404, { error: 'not_found', message: `Нет маршрута ${pathOf(request)}` }))
		.onError(({ error }) => {
			console.error(error);
			return json(500, { error: 'internal', message: error instanceof Error ? error.message : String(error) });
		});

	const server = Bun.serve({
		port: options.port ?? 3000,
		// Bun по умолчанию режет тело запроса на 128 МиБ (413); архивы бывают больше.
		maxRequestBodySize: 256 * 1024 * 1024,
		// Деплой идёт минутами, а uWS считает idle только по входящим данным: ping-и его не сбрасывают
		// (проверено), и при 60 с соединение рвётся посередине ответа. Время жизни ограничивают
		// SKY_DEPLOY_TIMEOUT_SEC, SKY_PROBE_TIMEOUT_SEC и таймаут клиента.
		idleTimeout: 0,
		// Несколько воркеров делят порт через SO_REUSEPORT (см. main: SKY_WORKERS).
		reusePort: options.reusePort === true,
		fetch: (request) => app.handle(request),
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

	const workers = Math.max(1, Number.parseInt(env.SKY_WORKERS ?? '1', 10) || 1);
	const port = Number(env.PORT ?? 3000) || 3000;

	// Многопроцессный режим: воркеры делят порт через SO_REUSEPORT, ядро балансирует запросы.
	if (workers > 1 && env.SKY_ROLE !== 'worker') {
		const script = process.argv[1] ?? 'src/server/index.ts';
		const children = new Map<number, Bun.Subprocess>();
		const spawnWorker = (): void => {
			const child = Bun.spawn(['bun', script], {
				env: { ...env, SKY_ROLE: 'worker', PORT: String(port) },
				stdin: 'ignore',
				stdout: 'inherit',
				stderr: 'inherit',
			});
			children.set(child.pid, child);
			void child.exited.then((code) => {
				children.delete(child.pid);
				console.error(`deploy-gate worker ${child.pid} завершился (${code}) — перезапуск`);
				spawnWorker();
			});
		};
		for (let index = 0; index < workers; index += 1) {
			spawnWorker();
		}
		const stop = (): void => {
			for (const child of children.values()) {
				child.kill();
			}
			process.exit(0);
		};
		process.on('SIGTERM', stop);
		process.on('SIGINT', stop);
		console.error(`deploy-gate: ${workers} воркеров на порту ${port}; состояние: ${config.stateFile}`);
		return 0;
	}

	const docker = createDocker(config.dockerSocket);
	const server = startServer({
		port,
		config,
		store,
		coolify: createCoolify(config.coolifyUrl, config.coolifyToken),
		docker,
		reusePort: workers > 1,
	});
	// При старте приводим TCP-роутеры Traefik в соответствие со списком баз (в т.ч. созданных раньше).
	void syncPostgresRoutes(store, config, docker).catch((error: Error) => {
		console.error(`pg routes: ${error.message}`);
	});
	console.log(`sky-deploy слушает порт ${server.port}; состояние: ${config.stateFile}; воркеров: ${workers}`);
	return 0;
}

if (import.meta.main) {
	const code = main(process.env);
	if (code !== 0) {
		process.exit(code);
	}
}
