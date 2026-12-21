import { describe, expect, test } from 'bun:test';
import type { AppRecord } from '@/state/index.ts';
import { buildPostgresRoutes } from './pg_routes.ts';

const app = (patch: Partial<AppRecord>): AppRecord => ({
	key: 'sample/x/y/demo',
	login: 'sample',
	repo: 'x/y',
	slug: 'demo',
	domainLabel: 'demo',
	...patch,
});

describe('buildPostgresRoutes', () => {
	test('one TCP router and service per database, routed by the app domain SNI', () => {
		const yaml = buildPostgresRoutes(
			[
				app({ db: { uuid: 'db-1', password: 'pw' } }),
				app({ key: 'sample/x/y/nodb', slug: 'nodb', domainLabel: 'nodb' }),
			],
			'sky-public.ru',
		);
		const parsed = Bun.YAML.parse(yaml) as {
			tcp: { routers: Record<string, Record<string, unknown>>; services: Record<string, Record<string, unknown>> };
		};
		expect(Object.keys(parsed.tcp.routers)).toEqual(['pg-demo']);
		expect(parsed.tcp.routers['pg-demo']).toMatchObject({
			rule: 'HostSNI(`demo.sky-public.ru`)',
			entryPoints: ['postgres'],
			service: 'pg-demo',
		});
		expect(parsed.tcp.services['pg-demo']).toEqual({
			loadBalancer: { servers: [{ address: 'db-1:5432' }] },
		});
	});

	test('no databases — empty mappings, still valid YAML', () => {
		const parsed = Bun.YAML.parse(buildPostgresRoutes([], 'sky-public.ru')) as { tcp: object };
		expect(parsed.tcp).toEqual({ routers: {}, services: {} });
	});
});
