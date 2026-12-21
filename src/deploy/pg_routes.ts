import { basename, dirname } from 'node:path';
import type { Config } from '@/config/index.ts';
import type { Docker } from '@/docker/index.ts';
import type { AppRecord, Store } from '@/state/index.ts';

const ENTRYPOINT = 'postgres';
const CERT_RESOLVER = 'letsencrypt';
const TLS_OPTIONS = 'pg';

/**
 * YAML для file-provider Traefik: по TCP-роутеру на каждую базу.
 * Маршрутизация по SNI — домен приложения (<slug>.<baseDomain>) на entrypoint postgres,
 * TLS терминируется Traefik (сертификат сайта уже есть), дальше чистый TCP в контейнер Postgres.
 *
 * ALPN: libpq 17+ / Npgsql в TLS ClientHello предлагают протокол «postgresql»; без опции
 * ALPN на TLS-слушателе Traefik отвечает alert no_application_protocol. Поэтому для роутеров
 * задаётся TLS-опция с alpnProtocols [postgresql].
 */
export function buildPostgresRoutes(apps: readonly AppRecord[], baseDomain: string): string {
	const routers: string[] = [];
	const services: string[] = [];
	for (const app of apps) {
		if (app.db === undefined) {
			continue;
		}
		const name = `pg-${app.slug}`;
		routers.push(
			`    ${name}:`,
			`      rule: HostSNI(\`${app.domainLabel}.${baseDomain}\`)`,
			'      entryPoints:',
			`        - ${ENTRYPOINT}`,
			'      tls:',
			`        certResolver: ${CERT_RESOLVER}`,
			`        options: ${TLS_OPTIONS}`,
			`      service: ${name}`,
		);
		services.push(
			`    ${name}:`,
			'      loadBalancer:',
			'        servers:',
			`          - address: "${app.db.uuid}:5432"`,
		);
	}
	return [
		'tls:',
		'  options:',
		`    ${TLS_OPTIONS}:`,
		'      alpnProtocols:',
		'        - postgresql',
		'tcp:',
		`  routers:${routers.length === 0 ? ' {}' : ''}`,
		...routers,
		`  services:${services.length === 0 ? ' {}' : ''}`,
		...services,
		'',
	].join('\n');
}

/** Перезаписывает dynamic-конфиг Traefik на хосте по текущему состоянию (список баз). */
export async function syncPostgresRoutes(store: Store, config: Config, docker: Docker): Promise<void> {
	await docker.writeHostFile({
		image: config.postgresImage,
		directory: dirname(config.pgRoutesFile),
		file: basename(config.pgRoutesFile),
		content: buildPostgresRoutes(store.apps, config.baseDomain),
		name: `sky-pg-routes-${process.pid}`,
	});
}
