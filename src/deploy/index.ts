import { rm } from 'node:fs/promises';
import { CoolifyError } from '@/coolify/index.ts';
import { TooLargeError } from '@/docker/index.ts';
import type { DeployDeps, DeployEvent } from './deps.ts';
import { ensurePostgres } from './database.ts';
import { syncPostgresRoutes } from './pg_routes.ts';
import { DeployError } from './error.ts';
import { failure } from './failure.ts';
import { logTail, LOG_TAIL_LINES } from './log.ts';
import { withLock } from './locks.ts';
import { waitDeployment } from './poll.ts';
import { defaultRuntime } from './runtime.ts';
import { spoolArchive } from './spool.ts';

export { DeployError } from './error.ts';
export { logTail as deploymentLogTail } from './log.ts';
export { planDeploy } from './plan.ts';
export type { DeployPlan, DeploySpec } from './plan.ts';
export type { DeployCoolify, DeployDeps, DeployEvent } from './deps.ts';
export type { DeployRuntime } from './runtime.ts';

/** Образы, чей деплой ещё идёт: их теги чистка других деплоев не трогает. */
const inFlight = new Set<string>();

/**
 * Конвейер деплоя: образ → приложение → база → деплой → проверка → чистка.
 * Ошибки уходят событием result failed; исключения наружу не выходят.
 */
export async function runDeploy(dependencies: DeployDeps): Promise<void> {
	const { store, coolify, docker, config, student, plan, body, emit, log } = dependencies;
	const runtime = dependencies.runtime ?? defaultRuntime;
	const imageRef = `${plan.image}:${plan.sha}`;
	const startedAt = Date.now();
	let stage = 'load';
	let failed = false;
	let failureDetail = '';
	const ping = setInterval(() => emit({ event: 'ping' }), 10_000);
	let spooled: string | null = null;
	try {
		// Тело сливается сразу, до блокировки: иначе параллельные workflow монорепо ждут её
		// без данных в соединении и попадают под idleTimeout сервера.
		try {
			spooled = await spoolArchive(body, config.maxImageBytes);
		} catch (error) {
			if (error instanceof TooLargeError) {
				throw new DeployError(`архив образа больше лимита ${config.maxImageBytes} байт`, 'load', {
					reason: 'too_large',
					max_bytes: config.maxImageBytes,
				});
			}
			const reason = error instanceof Error ? error.message : String(error);
			throw new DeployError(`запрос не дочитан: ${reason}`, 'load');
		}
		const archivePath = spooled;
		// Все workflow одного монорепо присылают архивы с одним временным именем deploy-app:<sha>.
		const port = await withLock(`image:${plan.sha}`, async () => {
			let resolved = plan.port ?? null;
			let summary: string;
			try {
				summary = await docker.load(Bun.file(archivePath).stream(), config.maxImageBytes);
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				throw new DeployError(`Docker не принял архив: ${reason}`, 'load');
			}
			const loaded = await docker.inspect(`deploy-app:${plan.sha}`);
			if (loaded === null) {
				throw new DeployError(
					`В архиве нет образа deploy-app:${plan.sha} (${summary === '' ? 'docker load прошёл' : summary}). Соберите образ с тегом deploy-app:<sha>`,
					'load',
				);
			}
			if (resolved === null) {
				const ports = loaded.exposedPorts;
				if (ports.length === 0) {
					throw new DeployError('в Dockerfile нет EXPOSE — укажите вход port', 'load');
				}
				if (ports.length > 1) {
					throw new DeployError(`в Dockerfile несколько EXPOSE (${ports.join(', ')}) — укажите вход port`, 'load', { ports });
				}
				resolved = ports[0];
			}
			await docker.tag(`deploy-app:${plan.sha}`, plan.image, plan.sha);
			await docker.remove(`deploy-app:${plan.sha}`);
			emit({ event: 'loaded', image: imageRef, port: resolved });
			return resolved;
		});
		inFlight.add(imageRef);

		await withLock(`app:${plan.key}`, async () => {
			store.ensureApp(plan.key, { login: student.login, repo: plan.repo, slug: plan.slugName });

			stage = 'coolify';
			const patch = { docker_registry_image_name: plan.image, docker_registry_image_tag: plan.sha, ports_exposes: String(port), domains: plan.url };
			let appUuid = store.app(plan.key)?.appUuid ?? null;
			if (appUuid !== null) {
				try {
					await coolify.patchApp(appUuid, patch);
				} catch (error) {
					if (!(error instanceof CoolifyError) || error.status !== 404) {
						throw error;
					}
					appUuid = null; // приложение удалено в GUI — создаём заново
				}
			}
			if (appUuid === null) {
				const created = await coolify.createApp({
					project_uuid: config.projectUuid,
					server_uuid: config.serverUuid,
					environment_name: config.envName,
					name: plan.image,
					docker_registry_image_name: plan.image,
					docker_registry_image_tag: plan.sha,
					ports_exposes: String(port),
					domains: plan.url,
					// Иначе Coolify добавляет healthcheck с curl/wget, которых нет в образах без shell.
					health_check_enabled: false,
					// Иначе скан-гейт может не запустить образ, которого нет в реестре.
					is_image_scan_enabled: false,
					limits_memory: config.appMemoryLimit,
					limits_cpus: config.appCpuLimit,
					instant_deploy: false,
				});
				appUuid = created.uuid;
			}
			store.updateApp(plan.key, { appUuid });
			const record = store.app(plan.key) ?? {
				key: plan.key,
				login: student.login,
				repo: plan.repo,
				slug: plan.slugName,
				domainLabel: plan.domainLabel,
				appUuid,
			};

			stage = 'database';
			// PostgreSQL и DATABASE_URL создаются всегда, вход workflow postgres игнорируется.
			await ensurePostgres(coolify, config, store, record, appUuid);
			// Новая база — обновляем TCP-роутеры Traefik, чтобы она была доступна снаружи.
			await syncPostgresRoutes(store, config, docker);

			stage = 'deploy';
			emit({ event: 'deploying', domain: plan.domain });
			const deploymentUuid = await coolify.deploy(appUuid);
			const deployment = await waitDeployment(runtime, coolify, deploymentUuid, config.deployTimeoutSec);
			if (deployment.status !== 'finished') {
				const timedOut = deployment.status === 'timeout';
				throw new DeployError(
					timedOut
						? `Деплой Coolify не закончился за ${config.deployTimeoutSec} с`
						: `Деплой Coolify завершился со статусом ${deployment.status}`,
					'deploy',
					{
						...(timedOut ? { error: 'timeout' } : {}),
						deployment: deploymentUuid,
						deployment_status: deployment.status,
						logs: deployment.logs,
					},
				);
			}

			stage = 'probe';
			const warnings: string[] = [];
			const deadline = runtime.now() + config.probeTimeoutSec * 1000;
			let lastStatus: number | null = null;
			for (;;) {
				lastStatus = await runtime.httpsStatus(`${plan.url}/`);
				if (lastStatus !== null && lastStatus < 500) {
					break;
				}
				if (runtime.now() >= deadline) {
					let containerLogs = '';
					try {
						containerLogs = (await coolify.logs(appUuid, LOG_TAIL_LINES)).logs ?? '';
					} catch (error) {
						containerLogs = `Логи контейнера недоступны: ${error instanceof Error ? error.message : String(error)}`;
					}
					throw new DeployError(
						`Приложение не ответило на https://${plan.domain}/ за ${config.probeTimeoutSec} с (последний статус: ${lastStatus ?? 'нет ответа'})`,
						'probe',
						{ http_status: lastStatus, logs: logTail(containerLogs) },
					);
				}
				await runtime.sleep(3_000);
			}
			if (!(await runtime.certificateValid(plan.domain))) {
				warnings.push("Сертификат Let's Encrypt ещё выпускается");
			}

			stage = 'cleanup';
			for (const tag of await docker.tags(plan.image)) {
				if (tag !== imageRef && !inFlight.has(tag)) {
					await docker.remove(tag);
				}
			}

			store.updateApp(plan.key, {
				domainLabel: plan.domainLabel,
				port,
				lastSha: plan.sha,
				lastDeployedAt: new Date().toISOString(),
			});
			emit({
				event: 'result',
				status: 'ok',
				url: plan.url,
				app: appUuid,
				image: imageRef,
				postgres: plan.postgres,
				warnings,
			});
		});
	} catch (caught) {
		failed = true;
		const error = caught instanceof Error ? caught : new Error(String(caught));
		const event: DeployEvent = failure(error, stage, plan);
		failureDetail = typeof event.message === 'string' ? event.message.replace(/\s+/g, ' ').slice(0, 200) : '';
		emit(event);
		if (event.stage === 'internal') {
			console.error(error);
		}
	} finally {
		clearInterval(ping);
		inFlight.delete(imageRef);
		if (spooled !== null) {
			await rm(spooled, { force: true });
		}
		const detail = failed && failureDetail !== '' ? ` error=${failureDetail}` : '';
		log(
			`${new Date().toISOString()} login=${student.login} key=${plan.key} stage=${failed ? stage : 'ok'} ${((Date.now() - startedAt) / 1000).toFixed(1)}s${detail}`,
		);
	}
}