import type { Config } from '@/config/index.ts';
import { CoolifyError } from '@/coolify/index.ts';
import type { Docker } from '@/docker/index.ts';
import { randomHex } from '@/naming/index.ts';
import type { AppRecord, Store } from '@/state/index.ts';
import type { DeployCoolify } from './deps.ts';
import { syncPostgresRoutes } from './pg_routes.ts';

export type EnsureAllPostgresResult = {
	/** Приложения, которым база создана/починена; для них поставлен redeploy. */
	ensured: string[];
	/** Поставленные в очередь деплои Coolify. */
	deployed: { app: string; deployment: string }[];
	errors: { key: string; error: string }[];
};

/** Шаг 8: PostgreSQL есть в Coolify, а в приложении лежит DATABASE_URL на неё. true — что-то изменилось. */
export async function ensurePostgres(
	coolify: DeployCoolify,
	config: Config,
	store: Store,
	record: AppRecord,
	appUuid: string,
): Promise<boolean> {
	let changed = false;
	let database = record.db;
	if (database !== undefined) {
		try {
			await coolify.database(database.uuid);
		} catch (error) {
			if (!(error instanceof CoolifyError) || error.status !== 404) {
				throw error;
			}
			database = undefined; // база удалена в GUI — создаётся заново с тем же паролем
		}
	}
	if (database === undefined) {
		const password = record.db?.password ?? randomHex(16); // 32 hex проходит DB_PASSWORD_PATTERN Coolify
		const created = await coolify.createPostgres({
			server_uuid: config.serverUuid,
			project_uuid: config.projectUuid,
			environment_name: config.envName,
			name: `${record.login}-${record.slug}`,
			postgres_user: 'app',
			postgres_password: password,
			postgres_db: 'app',
			image: config.postgresImage,
			limits_memory: config.dbMemoryLimit,
			instant_deploy: true,
		});
		database = { uuid: created.uuid, password };
		store.updateApp(record.key, { db: database });
		changed = true;
	}

	// Формат internal_db_url Coolify; хост — имя контейнера базы в сети coolify.
	const url = `postgres://app:${database.password}@${database.uuid}:5432/app`;
	const existing = (await coolify.envs(appUuid)).find((variable) => variable.key === 'DATABASE_URL' && !variable.is_preview);
	if (existing === undefined) {
		await coolify.createEnv(appUuid, 'DATABASE_URL', url);
		changed = true;
	} else if (existing.value !== url) {
		await coolify.patchEnv(appUuid, 'DATABASE_URL', url);
		changed = true;
	}
	return changed;
}

/**
 * Разовая/повторяемая проверка всех приложений шлюза: у каждого должна быть PostgreSQL и DATABASE_URL.
 * Если базу создали или поправили env — ставим redeploy, чтобы контейнер получил DATABASE_URL.
 */
export async function ensureAllPostgres(
	coolify: DeployCoolify,
	config: Config,
	store: Store,
	docker: Docker,
): Promise<EnsureAllPostgresResult> {
	const result: EnsureAllPostgresResult = { ensured: [], deployed: [], errors: [] };
	for (const app of store.apps) {
		if (app.appUuid === undefined) {
			continue;
		}
		try {
			if (await ensurePostgres(coolify, config, store, app, app.appUuid)) {
				result.ensured.push(app.key);
			}
		} catch (error) {
			result.errors.push({ key: app.key, error: error instanceof Error ? error.message : String(error) });
		}
	}

	if (result.ensured.length > 0) {
		await syncPostgresRoutes(store, config, docker);
	}

	for (const key of result.ensured) {
		const appUuid = store.app(key)?.appUuid;
		if (appUuid === undefined) {
			continue;
		}
		try {
			const deployment = await coolify.deploy(appUuid);
			result.deployed.push({ app: key, deployment });
		} catch (error) {
			result.errors.push({ key, error: error instanceof Error ? error.message : String(error) });
		}
	}
	return result;
}
