import { timingSafeEqual } from 'node:crypto';
import type { Config } from '@/config/index.ts';
import type { JsonObject, JsonValue } from '@/json_value.ts';
import { hashKey } from '@/naming/index.ts';
import type { AppRecord } from '@/state/index.ts';

export function json(status: number, body: JsonValue, headers: Record<string, string> = {}): Response {
	return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } });
}

export function methodNotAllowed(method: string, ...allowed: string[]): Response {
	return json(405, { error: 'method_not_allowed', message: `Метод ${method} не поддерживается` }, { Allow: allowed.join(', ') });
}

export function bearer(request: Request): string | null {
	return /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') ?? '')?.[1] ?? null;
}

/** Хеши выравнивают длины: timingSafeEqual требует буферов одинакового размера. */
export function sameSecret(given: string | null, expected: string): boolean {
	if (given === null) {
		return false;
	}
	// timingSafeEqual нет в WebCrypto — остаётся node:crypto.
	return timingSafeEqual(Buffer.from(hashKey(given), 'utf8'), Buffer.from(hashKey(expected), 'utf8'));
}

/** Представление приложения в admin/student API. */
export function appView(record: AppRecord, config: Config): JsonObject {
	return {
		repo: record.repo,
		name: record.slug,
		domain: `${record.domainLabel}.${config.baseDomain}`,
		image: record.lastSha !== undefined ? `${record.login}/${record.slug}:${record.lastSha}` : null,
		port: record.port ?? null,
		postgres: record.db !== undefined,
		lastDeployedAt: record.lastDeployedAt ?? null,
	};
}