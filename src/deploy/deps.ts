import type { Config } from '@/config/index.ts';
import type { CoolifyApi } from '@/coolify/index.ts';
import type { Docker } from '@/docker/index.ts';
import type { JsonObject } from '@/json_value.ts';
import type { Store, Student } from '@/state/index.ts';
import type { DeployPlan } from './plan.ts';
import type { DeployRuntime } from './runtime.ts';

/** Часть CoolifyApi, которая нужна конвейеру. */
export type DeployCoolify = Pick<
	CoolifyApi,
	'createApp' | 'patchApp' | 'envs' | 'createEnv' | 'patchEnv' | 'createPostgres' | 'database' | 'deploy' | 'deployment' | 'logs'
>;

/** Событие NDJSON-потока: loaded / deploying / ping / result. */
export type DeployEvent = JsonObject;

export type DeployDeps = {
	store: Store;
	coolify: DeployCoolify;
	docker: Docker;
	config: Config;
	student: Student;
	plan: DeployPlan;
	/** Тело запроса — архив docker save. Читается только после захвата блокировки образа. */
	body: ReadableStream<Uint8Array>;
	emit: (event: DeployEvent) => void;
	/** Одна итоговая строка запроса (в stderr сервера). */
	log: (line: string) => void;
	/** Время и сеть; в тестах заменяется (без реальных ожиданий и запросов). */
	runtime?: DeployRuntime;
};