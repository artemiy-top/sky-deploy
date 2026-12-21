export type Config = {
	coolifyUrl: string;
	coolifyToken: string;
	serverUuid: string;
	projectUuid: string;
	envName: string;
	adminToken: string;
	baseDomain: string;
	publicUrl: string;
	gateAppUuid?: string;
	dockerSocket: string;
	stateFile: string;
	appMemoryLimit: string;
	appCpuLimit: string;
	dbMemoryLimit: string;
	postgresImage: string;
	/** Файл dynamic-конфига Traefik с TCP-роутерами Postgres (каталог /data/coolify/proxy/dynamic на хосте). */
	pgRoutesFile: string;
	/** Публичный порт entrypoint Traefik, на котором доступны базы (TLS, SNI = домен приложения). */
	pgPublicPort: number;
	maxImageBytes: number;
	deployTimeoutSec: number;
	probeTimeoutSec: number;
};

/** Значения process.env могут отсутствовать — undefined здесь неизбежен на границе процесса. */
export type Env = Record<string, string | undefined>;

export class ConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ConfigError';
	}
}

export function loadConfig(env: Env): Config {
	const missing: string[] = [];
	const invalid: string[] = [];

	function text(name: string, fallback?: string): string {
		const value = env[name]?.trim();
		if (value) {
			return value;
		}
		if (fallback !== undefined) {
			return fallback;
		}
		missing.push(name);
		return '';
	}

	function integer(name: string, fallback: number): number {
		const raw = env[name]?.trim();
		if (!raw) {
			return fallback;
		}
		if (!/^\d+$/.test(raw) || Number(raw) <= 0) {
			invalid.push(`${name}=${raw}`);
			return fallback;
		}
		return Number(raw);
	}

	const config: Config = {
		coolifyUrl: text('SKY_COOLIFY_URL').replace(/\/+$/, ''),
		coolifyToken: text('SKY_COOLIFY_TOKEN'),
		serverUuid: text('SKY_SERVER_UUID'),
		projectUuid: text('SKY_PROJECT_UUID'),
		envName: text('SKY_ENV_NAME', 'production'),
		adminToken: text('SKY_ADMIN_TOKEN'),
		baseDomain: text('SKY_BASE_DOMAIN').replace(/^\.+|\.+$/g, ''),
		publicUrl: text('SKY_PUBLIC_URL').replace(/\/+$/, ''),
		gateAppUuid: env.SKY_GATE_APP_UUID?.trim() || undefined,
		dockerSocket: text('SKY_DOCKER_SOCKET', '/var/run/docker.sock'),
		stateFile: text('SKY_STATE_FILE', '/data/state.json'),
		appMemoryLimit: text('SKY_APP_MEMORY_LIMIT', '1g'),
		appCpuLimit: text('SKY_APP_CPU_LIMIT', '1'),
		dbMemoryLimit: text('SKY_DB_MEMORY_LIMIT', '512m'),
		postgresImage: text('SKY_POSTGRES_IMAGE', 'postgres:18-alpine'),
		pgRoutesFile: text('SKY_PG_ROUTES_FILE', '/data/coolify/proxy/dynamic/pg-routes.yml'),
		pgPublicPort: integer('SKY_PG_PUBLIC_PORT', 5454),
		maxImageBytes: integer('SKY_MAX_IMAGE_BYTES', 2147483648),
		deployTimeoutSec: integer('SKY_DEPLOY_TIMEOUT_SEC', 600),
		probeTimeoutSec: integer('SKY_PROBE_TIMEOUT_SEC', 120),
	};

	if (missing.length > 0 || invalid.length > 0) {
		const parts: string[] = [];
		if (missing.length > 0) {
			parts.push(`не заданы обязательные переменные: ${missing.join(', ')}`);
		}
		if (invalid.length > 0) {
			parts.push(`некорректные значения (нужно целое > 0): ${invalid.join(', ')}`);
		}
		throw new ConfigError(parts.join('; '));
	}
	return config;
}