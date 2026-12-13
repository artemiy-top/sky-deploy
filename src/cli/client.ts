import type { Env } from '@/config/index.ts';
import { describeBody } from '@/coolify/index.ts';
import type { JsonValue } from '@/json_value.ts';
import { die } from './output.ts';

const env: Env = process.env;

/** Доменное имя и репозиторий шлюза по умолчанию (переопределяются SKY_* переменными). */
const DEFAULT_GATE_HOST = 'deploy.sky-public.ru';
const DEFAULT_BASE_DOMAIN = 'sky-public.ru';
const DEFAULT_GATE_REPO = 'artemiy-top/sky-deploy';
const DEFAULT_GATE_BRANCH = 'master';

export function requiredEnv(name: string): string {
	const value = env[name]?.trim();
	if (!value) {
		die(`Не задана переменная ${name}`);
	}
	return value;
}

export function optionalEnv(name: string): string | null {
	return env[name]?.trim() ?? null;
}

export function gateHost(): string {
	return optionalEnv('SKY_GATE_HOST') ?? DEFAULT_GATE_HOST;
}

export function baseDomain(): string {
	return (optionalEnv('SKY_BASE_DOMAIN') ?? DEFAULT_BASE_DOMAIN).replace(/^\.+|\.+$/g, '');
}

export function gateRepo(): string {
	return optionalEnv('SKY_GATE_REPO') ?? DEFAULT_GATE_REPO;
}

export function gateBranch(): string {
	return optionalEnv('SKY_GATE_BRANCH') ?? DEFAULT_GATE_BRANCH;
}

/** HTTP-вызовы к самому шлюзу (admin API). */
export async function api<T>(path: string, init: { method?: string; body?: JsonValue } = {}): Promise<T> {
	const url = requiredEnv('SKY_DEPLOY_URL').replace(/\/+$/, '');
	const token = requiredEnv('SKY_DEPLOY_ADMIN_TOKEN');
	const response = await fetch(`${url}${path}`, {
		method: init.method ?? 'GET',
		headers: {
			Authorization: `Bearer ${token}`,
			...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
		},
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
	});
	const text = await response.text();
	// JSON.parse возвращает any; тело ответа читаем как JsonValue.
	const parsed: JsonValue = text === '' ? null : JSON.parse(text);
	if (!response.ok) {
		die(`Шлюз ответил ${response.status}: ${describeBody(parsed)}`);
	}
	return parsed as T;
}