import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { APP_URL, archive, cleanupDirs, harness, IMAGE, KEY, result, SHA, type ArchiveContents, type Harness } from './test_harness.ts';
import { ensureAllPostgres } from './database.ts';

afterEach(cleanupDirs);

describe('runDeploy', () => {
	let h: Harness;
	beforeEach(() => {
		h = harness();
	});

	test('first deploy creates the Coolify app from the loaded image and reports ok', async () => {
		const events = await h.run();

		expect(events.map((event) => event.event)).toEqual(['loaded', 'deploying', 'result']);
		expect(events[0]).toEqual({ event: 'loaded', image: `${IMAGE}:${SHA}`, port: 3000 });
		expect(h.coolify.apps.get('uuid-1')).toEqual({
			project_uuid: 'prj',
			server_uuid: 'srv',
			environment_name: 'production',
			name: IMAGE,
			docker_registry_image_name: IMAGE,
			docker_registry_image_tag: SHA,
			ports_exposes: '3000',
			domains: APP_URL,
			health_check_enabled: false,
			is_image_scan_enabled: false,
			limits_memory: '1g',
			limits_cpus: '1',
			instant_deploy: false,
		});
		expect(h.coolify.calls).toEqual(['createApp', 'createPostgres', 'createEnv', 'deploy']);
		const record = h.store.app(KEY);
		const password = record?.db?.password;
		if (password === undefined) {
			throw new Error('db record expected after the first deploy');
		}
		expect(password).toMatch(/^[0-9a-f]{32}$/);
		expect(h.coolify.envs.get('uuid-1')?.get('DATABASE_URL')).toBe(`postgres://app:${password}@uuid-2:5432/app`);
		expect(result(events)).toEqual({
			event: 'result',
			status: 'ok',
			url: APP_URL,
			app: 'uuid-1',
			image: `${IMAGE}:${SHA}`,
			postgres: true,
			warnings: [],
		});
		expect(h.store.app(KEY)).toEqual({
			key: KEY,
			login: 'sample',
			repo: 'artemiy-top/demo',
			slug: 'demo',
			domainLabel: 'demo',
			appUuid: 'uuid-1',
			port: 3000,
			db: { uuid: 'uuid-2', password },
			lastSha: SHA,
			lastDeployedAt: expect.any(String),
		});
		expect(await h.docker.docker.tags(IMAGE)).toEqual([`${IMAGE}:${SHA}`]);
	});

	test('second deploy patches the app, switches the tag and removes the old image tag', async () => {
		await h.run();
		h.coolify.calls.length = 0;

		h.docker.setArchive({ ref: 'deploy-app:b2c3d4e5f6', ports: [3000] });
		const events = await h.run({ sha: 'b2c3d4e5f6' });

		expect(h.coolify.calls).toEqual(['patchApp', 'deploy']);
		expect(h.coolify.apps.get('uuid-1')).toMatchObject({
			name: IMAGE,
			docker_registry_image_name: IMAGE,
			docker_registry_image_tag: 'b2c3d4e5f6',
			domains: APP_URL,
		});
		expect(result(events)).toMatchObject({ status: 'ok', app: 'uuid-1', image: `${IMAGE}:b2c3d4e5f6` });
		expect(await h.docker.docker.tags(IMAGE)).toEqual([`${IMAGE}:b2c3d4e5f6`]);
		expect(h.store.app(KEY)?.lastSha).toBe('b2c3d4e5f6');
	});

	test('postgres: the database is created once and DATABASE_URL follows it', async () => {
		await h.run({ postgres: true });
		const record = h.store.app(KEY);
		if (record?.db === undefined) {
			throw new Error('db record expected after the first deploy');
		}
		const password = record.db.password;
		expect(password).toMatch(/^[0-9a-f]{32}$/);
		expect(h.coolify.apps.get('uuid-2')).toMatchObject({
			server_uuid: 'srv',
			project_uuid: 'prj',
			environment_name: 'production',
			name: 'sample-demo',
			postgres_user: 'app',
			postgres_password: password,
			postgres_db: 'app',
			image: 'postgres:18-alpine',
			limits_memory: '512m',
			instant_deploy: true,
		});
		expect(h.coolify.envs.get('uuid-1')?.get('DATABASE_URL')).toBe(`postgres://app:${password}@uuid-2:5432/app`);

		// повторный деплой ничего не пересоздаёт
		expect(result(await h.run({ postgres: true }))).toMatchObject({ postgres: true });
		expect(h.coolify.calls.filter((call) => ['createPostgres', 'createEnv', 'patchEnv'].includes(call))).toHaveLength(2);

		// базу удалили в GUI — пересоздаётся с тем же паролем, URL указывает на новый контейнер
		h.coolify.databases.delete('uuid-2');
		await h.run({ postgres: true });
		expect(h.store.app(KEY)?.db).toEqual({ uuid: 'uuid-3', password });
		expect(h.coolify.envs.get('uuid-1')?.get('DATABASE_URL')).toBe(`postgres://app:${password}@uuid-3:5432/app`);
		expect(h.coolify.calls.filter((call) => ['createPostgres', 'createEnv', 'patchEnv'].includes(call))).toHaveLength(4);

		// повторный деплой с существующей базой не создаёт новых баз и env
		h.coolify.calls.length = 0;
		await h.run();
		expect(h.coolify.calls).toEqual(['patchApp', 'deploy']);
	});

	test('ensureAllPostgres: backfills an existing app without a database and queues its redeploy', async () => {
		const local = harness();
		local.store.ensureApp(KEY, { login: 'sample', repo: 'artemiy-top/demo', slug: 'demo' });
		local.store.updateApp(KEY, { appUuid: 'uuid-1', domainLabel: 'demo', port: 3000 });
		local.coolify.envs.set('uuid-1', new Map());

		const first = await ensureAllPostgres(local.coolify.coolify, local.config, local.store, local.docker.docker);
		expect(first).toEqual({
			ensured: [KEY],
			deployed: [{ app: KEY, deployment: 'dep-uuid-1' }],
			errors: [],
		});
		expect(local.coolify.calls).toEqual(['createPostgres', 'createEnv', 'deploy']);
		expect(local.store.app(KEY)?.db).toEqual({ uuid: 'uuid-1', password: expect.stringMatching(/^[0-9a-f]{32}$/) });

		const second = await ensureAllPostgres(local.coolify.coolify, local.config, local.store, local.docker.docker);
		expect(second).toEqual({ ensured: [], deployed: [], errors: [] });
		expect(local.coolify.calls).toEqual(['createPostgres', 'createEnv', 'deploy']);
	});

	test.each<[string, ArchiveContents, string]>([
		['archive without EXPOSE', { ref: `deploy-app:${SHA}`, ports: [] }, 'нет EXPOSE'],
		['several EXPOSE ports', { ref: `deploy-app:${SHA}`, ports: [80, 443] }, 'несколько EXPOSE'],
		['archive with another image', { ref: 'deploy-app:other', ports: [80] }, 'В архиве нет образа'],
	])('%s fails at stage load before any Coolify call', async (_name, contents, message) => {
		h.docker.setArchive(contents);
		const events = await h.run();
		expect(result(events)).toMatchObject({ status: 'failed', stage: 'load', error: 'load' });
		expect(String(result(events).message)).toContain(message);
		expect(h.coolify.calls).toEqual([]);
	});

	test('oversized archive fails at stage load with too_large', async () => {
		const events = await h.run({}, archive(2_048));
		expect(result(events)).toMatchObject({ status: 'failed', stage: 'load', error: 'load', reason: 'too_large', max_bytes: 1024 });
	});

	test('failed Coolify deployment returns the log tail without hidden lines', async () => {
		h.coolify.behaviour.statuses = ['failed'];
		const events = await h.run();
		expect(result(events)).toMatchObject({
			status: 'failed',
			stage: 'deploy',
			error: 'deploy',
			deployment: 'dep-uuid-1',
			deployment_status: 'failed',
			logs: 'pull ok\nFailed to start',
		});
		expect(String(result(events).message)).toContain('failed');
	});

	test('deployment timeout is reported with error=timeout', async () => {
		h.coolify.behaviour.statuses = ['in_progress', 'in_progress'];
		const events = await h.run(); // часы идут только в runtime.sleep: два опроса при лимите 1 с
		expect(result(events)).toMatchObject({ status: 'failed', stage: 'deploy', error: 'timeout', deployment_status: 'timeout' });
	});

	test('domain conflict from Coolify is domain_taken with conflicts', async () => {
		h.coolify.behaviour.createStatus = 409;
		const events = await h.run();
		expect(result(events)).toMatchObject({
			status: 'failed',
			stage: 'coolify',
			error: 'domain_taken',
			conflicts: [{ fqdn: 'other.sky-public.ru' }],
			domain: 'demo.sky-public.ru',
			coolify_status: 409,
		});
	});

	test('app deleted in Coolify is recreated on the next deploy', async () => {
		await h.run();
		h.coolify.behaviour.patchStatus = 404;
		h.coolify.calls.length = 0;

		const events = await h.run();
		expect(h.coolify.calls).toEqual(['patchApp', 'createApp', 'createEnv', 'deploy']);
		expect(result(events)).toMatchObject({ status: 'ok', app: 'uuid-3' });
		expect(h.store.app(KEY)?.appUuid).toBe('uuid-3');
	});

	test('app that never answers fails at stage probe with container logs', async () => {
		h.setProbe(502);
		const events = await h.run(); // два зонда: 502, пауза 3 с, 502 — лимит 1 с истёк
		expect(result(events)).toMatchObject({ status: 'failed', stage: 'probe', http_status: 502, logs: 'Error: listen EADDRINUSE' });
	});

	test('invalid certificate is a warning, not a failure', async () => {
		h.setCertificate(false);
		expect(result(await h.run())).toMatchObject({ status: 'ok', warnings: ["Сертификат Let's Encrypt ещё выпускается"] });
	});
});