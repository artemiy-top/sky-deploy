import type { JsonObject, JsonValue } from '@/json_value.ts';

export class CoolifyError extends Error {
	constructor(
		readonly status: number,
		readonly body: JsonValue,
		message?: string,
	) {
		super(message ?? `Coolify ответил ${status}: ${describeBody(body)}`);
		this.name = 'CoolifyError';
	}
}

export type ServerInfo = { uuid: string; name: string };
export type ProjectInfo = { uuid: string; name: string };
export type EnvironmentInfo = { uuid: string; name: string };
export type ApplicationInfo = { uuid: string; name: string };
export type EnvVar = { uuid: string; key: string; value?: string | null; is_preview?: boolean };
export type StorageInfo = { mount_path: string; fs_path?: string; is_host_file?: boolean };
export type StoragesInfo = { persistent_storages: StorageInfo[]; file_storages: StorageInfo[] };
export type DeploymentInfo = { status?: string; logs?: string | null };
export type EnvInput = { key: string; value: string; is_preview: false };

/** Клиент Coolify API v1. Не-2xx и сетевые ошибки — CoolifyError, без ретраев. */
export interface CoolifyApi {
	/** GET /version, текст вида v4.7.10. */
	version(): Promise<string>;
	servers(): Promise<ServerInfo[]>;
	projects(): Promise<ProjectInfo[]>;
	createProject(name: string, description: string): Promise<{ uuid: string }>;
	environments(uuid: string): Promise<EnvironmentInfo[]>;
	createEnvironment(uuid: string, name: string): Promise<{ uuid: string }>;
	applications(): Promise<ApplicationInfo[]>;
	/** POST /applications/public — из git-репозитория, build_pack задан в теле. */
	createGateApp(body: JsonObject): Promise<{ uuid: string }>;
	/** POST /applications/dockerimage — готовый образ без git. */
	createApp(body: JsonObject): Promise<{ uuid: string }>;
	patchApp(uuid: string, body: JsonObject): Promise<{ uuid: string }>;
	storages(uuid: string): Promise<StoragesInfo>;
	createStorage(uuid: string, body: JsonObject): Promise<JsonValue>;
	envs(uuid: string): Promise<EnvVar[]>;
	createEnv(uuid: string, key: string, value: string): Promise<JsonValue>;
	/** PATCH /envs ищет переменную по ключу (не по uuid) и обновляет значение. */
	patchEnv(uuid: string, key: string, value: string): Promise<JsonValue>;
	/** Upsert по ключу. */
	bulkEnvs(uuid: string, data: EnvInput[]): Promise<JsonValue>;
	createPostgres(body: JsonObject): Promise<{ uuid: string }>;
	/** 404 — база удалена. */
	database(uuid: string): Promise<JsonValue>;
	/** POST /deploy → uuid постановки деплоя. */
	deploy(uuid: string): Promise<string>;
	deployment(uuid: string): Promise<DeploymentInfo>;
	/** Хвост логов контейнера приложения. */
	logs(uuid: string, lines: number): Promise<{ logs?: string }>;
}

const REQUEST_TIMEOUT_MS = 60_000;
const enc = encodeURIComponent;

/** Тело ответа: JSON либо текст (версия, страница ошибки). */
function parseBody(text: string): JsonValue {
	if (text === '') {
		return null;
	}
	try {
		return JSON.parse(text);
	} catch {
		return text;
	}
}

export function describeBody(body: JsonValue): string {
	if (typeof body === 'string') {
		return body.trim() || '(пустой ответ)';
	}
	if (typeof body !== 'object' || body === null || Array.isArray(body)) {
		return String(body);
	}
	const message = typeof body.message === 'string' ? body.message : '';
	if (body.errors !== undefined && typeof body.errors === 'object' && body.errors !== null) {
		const details = Object.entries(body.errors)
			.map(([field, value]) => `${field}: ${Array.isArray(value) ? value.join(' ') : String(value)}`)
			.join('; ');
		return [message, details].filter(Boolean).join(' — ');
	}
	return message || JSON.stringify(body);
}

export function createCoolify(url: string, token: string): CoolifyApi {
	async function call<T>(method: string, path: string, body?: JsonObject): Promise<T> {
		let response: Response;
		try {
			response = await fetch(`${url}/api/v1${path}`, {
				method,
				headers: {
					Authorization: `Bearer ${token}`,
					Accept: 'application/json',
					...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
			});
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			throw new CoolifyError(0, null, `Coolify ${url} недоступен: ${reason}`);
		}
		const text = await response.text();
		const parsed = parseBody(text);
		if (!response.ok) {
			throw new CoolifyError(response.status, parsed);
		}
		return parsed as T;
	}

	/** Ответ без uuid (Coolify вернул 200 с message) — тоже ошибка. */
	async function createApp(path: string, body: JsonObject): Promise<{ uuid: string }> {
		const created = await call<{ uuid?: string; message?: string }>('POST', path, body);
		if (typeof created?.uuid !== 'string') {
			throw new CoolifyError(200, created ?? null, `Coolify не создал ресурс: ${created?.message ?? 'нет uuid в ответе'}`);
		}
		return { uuid: created.uuid };
	}

	async function deploy(uuid: string): Promise<string> {
		const result = await call<{ deployments?: Array<{ deployment_uuid?: string; message?: string }> }>('POST', '/deploy', { uuid });
		const first = result.deployments?.[0];
		if (typeof first?.deployment_uuid !== 'string') {
			throw new CoolifyError(200, result ?? null, `Coolify не поставил деплой в очередь: ${first?.message ?? 'нет deployment_uuid в ответе'}`);
		}
		return first.deployment_uuid;
	}

	return {
		version: async () => String(await call('GET', '/version')),
		servers: () => call<ServerInfo[]>('GET', '/servers'),
		projects: () => call<ProjectInfo[]>('GET', '/projects'),
		createProject: (name, description) => call<{ uuid: string }>('POST', '/projects', { name, description }),
		environments: (uuid) => call<EnvironmentInfo[]>('GET', `/projects/${enc(uuid)}/environments`),
		createEnvironment: (uuid, name) => call<{ uuid: string }>('POST', `/projects/${enc(uuid)}/environments`, { name }),
		applications: () => call<ApplicationInfo[]>('GET', '/applications'),

		createGateApp: (body) => createApp('/applications/public', body),
		createApp: (body) => createApp('/applications/dockerimage', body),
		patchApp: (uuid, body) => call<{ uuid: string }>('PATCH', `/applications/${enc(uuid)}`, body),

		storages: (uuid) => call<StoragesInfo>('GET', `/applications/${enc(uuid)}/storages`),
		createStorage: (uuid, body) => call('POST', `/applications/${enc(uuid)}/storages`, body),

		envs: (uuid) => call<EnvVar[]>('GET', `/applications/${enc(uuid)}/envs`),
		createEnv: (uuid, key, value) => call('POST', `/applications/${enc(uuid)}/envs`, { key, value, is_preview: false }),
		patchEnv: (uuid, key, value) => call('PATCH', `/applications/${enc(uuid)}/envs`, { key, value, is_preview: false }),
		bulkEnvs: (uuid, data) => call('PATCH', `/applications/${enc(uuid)}/envs/bulk`, { data: data.map((entry) => ({ ...entry })) }),

		createPostgres: (body) => call<{ uuid: string }>('POST', '/databases/postgresql', body),
		database: (uuid) => call('GET', `/databases/${enc(uuid)}`),

		deploy,
		deployment: (uuid) => call<DeploymentInfo>('GET', `/deployments/${enc(uuid)}`),
		logs: (uuid, lines) => call<{ logs?: string }>('GET', `/applications/${enc(uuid)}/logs?lines=${lines}`),
	};
}