import https from 'node:https';
import { createCoolify, type CoolifyApi, type EnvInput, type StorageInfo } from '@/coolify/index.ts';
import { randomHex } from '@/naming/index.ts';
import { deploymentLogTail } from '@/deploy/index.ts';
import { baseDomain, gateBranch, gateHost, gateRepo, optionalEnv, requiredEnv } from './client.ts';
import { die } from './output.ts';

const INIT_TIMEOUT_SEC = 600;
const HEALTH_TIMEOUT_MS = 120_000;
const GATE_NAME = 'deploy-gate';
const PROJECT_NAME = 'students';
const ENV_NAME = 'production';

/** Статус деплоя Coolify каждые 3 с до конца; провал — с хвостом логов. */
async function waitDeploy(coolify: CoolifyApi, uuid: string): Promise<void> {
	const deadline = Date.now() + INIT_TIMEOUT_SEC * 1000;
	for (;;) {
		const info = await coolify.deployment(uuid);
		const status = info.status ?? '';
		process.stdout.write(`\r  деплой ${status || '…'}   `);
		if (status === 'finished') {
			process.stdout.write('\n');
			return;
		}
		if (status === 'failed' || status === 'cancelled-by-user' || status === 'skipped') {
			process.stdout.write('\n');
			die(`Деплой завершился со статусом ${status}. Хвост логов:\n${deploymentLogTail(info.logs ?? null) || '(лог пуст)'}`);
		}
		if (Date.now() >= deadline) {
			process.stdout.write('\n');
			die(
				`Деплой не закончился за ${INIT_TIMEOUT_SEC} с (статус ${status || '…'}). Хвост логов:\n${deploymentLogTail(info.logs ?? null) || '(лог пуст)'}`,
			);
		}
		await Bun.sleep(3_000);
	}
}

async function waitHealthz(url: string): Promise<boolean> {
	const deadline = Date.now() + HEALTH_TIMEOUT_MS;
	for (;;) {
		const { promise, resolve } = Promise.withResolvers<boolean>();
		const request = https.get(url, { rejectUnauthorized: false, timeout: 5_000 }, (response) => {
			response.resume();
			resolve(response.statusCode === 200);
		});
		request.on('timeout', () => request.destroy(new Error('timeout')));
		request.on('error', () => resolve(false));
		if (await promise) {
			return true;
		}
		if (Date.now() >= deadline) {
			return false;
		}
		await Bun.sleep(3_000);
	}
}

function mountPaths(storages: { persistent_storages: StorageInfo[]; file_storages: StorageInfo[] }): Set<string> {
	return new Set([...storages.persistent_storages, ...storages.file_storages].map((storage) => storage.mount_path));
}

/** Идемпотентная установка шлюза: проект, приложение, хранилища, переменные, деплой. */
export async function init(): Promise<void> {
	const coolifyUrl = requiredEnv('SKY_COOLIFY_URL').replace(/\/+$/, '');
	const token = requiredEnv('SKY_COOLIFY_TOKEN');
	const coolify = createCoolify(coolifyUrl, token);
	const host = gateHost();

	// 1. Без v4.7.10 Coolify не запускает локально загруженный образ, на этом держится весь шлюз.
	const version = (await coolify.version()).trim();
	const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version);
	if (match === null) {
		die(`Не удалось разобрать версию Coolify: «${version}»`);
	}
	const [major, minor, patch] = [Number(match[1]), Number(match[2]), Number(match[3])];
	const outdated = major < 4 || (major === 4 && (minor < 7 || (minor === 7 && patch < 10)));
	if (outdated) {
		die(`Нужен Coolify ≥ v4.7.10 (у инстанса ${version}), обновите в Settings → Update`);
	}
	console.log(`Coolify ${version}`);

	// 2. Сервер.
	let serverUuid = optionalEnv('SKY_SERVER_UUID') ?? '';
	if (serverUuid === '') {
		const servers = await coolify.servers();
		if (servers.length !== 1) {
			die(
				`Coolify знает ${servers.length} серверов — задайте SKY_SERVER_UUID:\n${servers
					.map((server) => `  ${server.uuid}  ${server.name}`)
					.join('\n')}`,
			);
		}
		serverUuid = servers[0].uuid;
	}

	// 3. Проект и окружение.
	// Существующий проект «Students» переиспользуется (Coolify хранит имя как ввели).
	let projectUuid = (await coolify.projects()).find((project) => project.name.toLowerCase() === PROJECT_NAME)?.uuid;
	if (projectUuid === undefined) {
		projectUuid = (await coolify.createProject(PROJECT_NAME, 'Приложения студентов (sky-deploy)')).uuid;
		console.log(`Создан проект ${PROJECT_NAME}`);
	}
	const environments = await coolify.environments(projectUuid);
	if (!environments.some((environment) => environment.name === ENV_NAME)) {
		await coolify.createEnvironment(projectUuid, ENV_NAME);
		console.log(`Создано окружение ${ENV_NAME}`);
	}

	// 4. Приложение шлюза.
	const existingGate = (await coolify.applications()).find((application) => application.name === GATE_NAME);
	let gateUuid: string;
	if (existingGate !== undefined) {
		gateUuid = existingGate.uuid;
		console.log(`Приложение ${GATE_NAME} уже есть (${gateUuid})`);
	} else {
		gateUuid = (
			await coolify.createGateApp({
				project_uuid: projectUuid,
				server_uuid: serverUuid,
				environment_name: ENV_NAME,
				git_repository: `https://github.com/${gateRepo()}`,
				git_branch: gateBranch(),
				build_pack: 'dockerfile',
				ports_exposes: '3000',
				name: GATE_NAME,
				domains: `https://${host}`,
				health_check_enabled: false,
				is_image_scan_enabled: false,
				instant_deploy: false,
			})
		).uuid;
		console.log(`Создано приложение ${GATE_NAME} (${gateUuid})`);
	}

	// 5. Хранилища: состояние и сокет Docker.
	const mounted = mountPaths(await coolify.storages(gateUuid));
	if (!mounted.has('/data')) {
		await coolify.createStorage(gateUuid, { type: 'persistent', name: 'data', mount_path: '/data' });
		console.log('Добавлено хранилище /data');
	}
	if (!mounted.has('/var/run/docker.sock')) {
		await coolify.createStorage(gateUuid, {
			type: 'file',
			mount_path: '/var/run/docker.sock',
			fs_path: '/var/run/docker.sock',
			is_host_file: true,
		});
		console.log('Добавлен маунт /var/run/docker.sock');
	}

	// 6. Ключ администратора: из переменной, иначе прежний из Coolify, иначе новый.
	let adminToken = optionalEnv('SKY_ADMIN_TOKEN') ?? '';
	if (adminToken === '') {
		const stored = (await coolify.envs(gateUuid)).find((variable) => variable.key === 'SKY_ADMIN_TOKEN' && !variable.is_preview);
		adminToken = stored?.value?.trim() || randomHex(16);
	}

	// 7. Переменные шлюза.
	const pairs: Array<[string, string]> = [
		['SKY_COOLIFY_URL', coolifyUrl],
		['SKY_COOLIFY_TOKEN', token],
		['SKY_ADMIN_TOKEN', adminToken],
		['SKY_BASE_DOMAIN', baseDomain()],
		['SKY_PUBLIC_URL', `https://${host}`],
		['SKY_GATE_APP_UUID', gateUuid],
		['SKY_PROJECT_UUID', projectUuid],
		['SKY_SERVER_UUID', serverUuid],
		['SKY_ENV_NAME', ENV_NAME],
	];
	const variables: EnvInput[] = pairs.map(([key, value]) => ({ key, value, is_preview: false }));
	await coolify.bulkEnvs(gateUuid, variables);
	console.log('Переменные окружения обновлены');

	// 8. Деплой и проверка.
	console.log(`Деплой ${GATE_NAME}…`);
	const deploymentUuid = await coolify.deploy(gateUuid);
	await waitDeploy(coolify, deploymentUuid);
	if (!(await waitHealthz(`https://${host}/healthz`))) {
		const containerLogs = (await coolify.logs(gateUuid, 80)).logs ?? null;
		die(
			`Шлюз не ответил на https://${host}/healthz за ${HEALTH_TIMEOUT_MS / 1000} с. Лог контейнера:\n${deploymentLogTail(containerLogs) || '(пуст)'}`,
		);
	}

	// 9. Что делать дальше.
	console.log(`
Шлюз работает: https://${host}
  проект Coolify: ${PROJECT_NAME} (${projectUuid})
  приложение: ${GATE_NAME} (${gateUuid})
  документация: https://github.com/${gateRepo()}#readme

Добавьте в оболочку:
  export SKY_DEPLOY_URL=https://${host}
  export SKY_DEPLOY_ADMIN_TOKEN=${adminToken}

Дальше: bun cli.ts student add sample "Demo (e2e)"
`);
}