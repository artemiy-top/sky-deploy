import type { Config } from '@/config/index.ts';
import { CoolifyError } from '@/coolify/index.ts';
import { randomHex } from '@/naming/index.ts';
import type { AppRecord, Store } from '@/state/index.ts';
import type { DeployCoolify } from './deps.ts';

/** Шаг 8: PostgreSQL есть в Coolify, а в приложении лежит DATABASE_URL на неё. */
export async function ensurePostgres(
	coolify: DeployCoolify,
	config: Config,
	store: Store,
	record: AppRecord,
	appUuid: string,
): Promise<void> {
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
	}

	// Формат internal_db_url Coolify; хост — имя контейнера базы в сети coolify.
	const url = `postgres://app:${database.password}@${database.uuid}:5432/app`;
	const existing = (await coolify.envs(appUuid)).find((variable) => variable.key === 'DATABASE_URL' && !variable.is_preview);
	if (existing === undefined) {
		await coolify.createEnv(appUuid, 'DATABASE_URL', url);
	} else if (existing.value !== url) {
		await coolify.patchEnv(appUuid, 'DATABASE_URL', url);
	}
}