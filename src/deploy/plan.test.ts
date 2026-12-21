import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { JsonValue } from '@/json_value.ts';
import { Store } from '@/state/index.ts';
import { DeployError } from './error.ts';
import { planDeploy } from './plan.ts';

const SHA = 'a1b2c3d';
const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function emptyStore(): Store {
	const dir = mkdtempSync(join(tmpdir(), 'sky-plan-'));
	dirs.push(dir);
	return Store.load(join(dir, 'state.json'));
}

const valid = { sha: SHA, repo: 'artemiy-top/My_App' };

describe('planDeploy', () => {
	test('derives key, image and domain from the repository, or from name', () => {
		const plan = planDeploy(emptyStore(), 'sample', valid, 'sky-public.ru');
		expect(plan).toEqual({
			key: 'sample/artemiy-top/my_app/my-app',
			repo: 'artemiy-top/My_App',
			slugName: 'my-app',
			domainLabel: 'my-app',
			domain: 'my-app.sky-public.ru',
			url: 'https://my-app.sky-public.ru',
			image: 'sample/my-app',
			sha: SHA,
			postgres: true,
		});
		expect(plan.port).toBeUndefined();

		const named = planDeploy(
			emptyStore(),
			'sample',
			{ ...valid, name: 'Backend API', domain: 'api', port: 8080, postgres: 'true' },
			'sky-public.ru',
		);
		expect(named).toMatchObject({
			key: 'sample/artemiy-top/my_app/backend-api',
			slugName: 'backend-api',
			image: 'sample/backend-api',
			domainLabel: 'api',
			domain: 'api.sky-public.ru',
			port: 8080,
			postgres: true,
		});
	});

	test('postgres is always enabled even when the workflow sends false', () => {
		expect(planDeploy(emptyStore(), 'sample', { ...valid, postgres: false }, 'sky-public.ru').postgres).toBe(true);
	});

	test.each<[string, JsonValue]>([
		['not an object', 'x'],
		['bad sha', { sha: 'XYZ', repo: 'a/b' }],
		['bad repo', { sha: SHA, repo: 'ab' }],
		['unsluggable repo name', { sha: SHA, repo: 'a/夏' }],
		['bad domain', { sha: SHA, repo: 'a/b', domain: 'My App' }],
		['port as string', { sha: SHA, repo: 'a/b', port: '3000' }],
		['port out of range', { sha: SHA, repo: 'a/b', port: 70000 }],
	])('%s is rejected with 422 invalid_spec', (_name, spec) => {
		let error: Error | null = null;
		try {
			planDeploy(emptyStore(), 'sample', spec, 'sky-public.ru');
		} catch (caught) {
			error = caught instanceof Error ? caught : new Error(String(caught));
		}
		expect(error).toBeInstanceOf(DeployError);
		expect(error).toMatchObject({ status: 422, extra: { error: 'invalid_spec' } });
	});

	test('port 0 means «take it from EXPOSE»', () => {
		expect(planDeploy(emptyStore(), 'sample', { ...valid, port: 0 }, 'sky-public.ru').port).toBeUndefined();
	});

	test('a domain label held by another app is 409 with its owner', () => {
		const store = emptyStore();
		store.ensureApp('other/x/y/sky-demo', { login: 'other', repo: 'x/y', slug: 'sky-demo' }).domainLabel = 'sky-demo';
		store.ensureApp('sample/a/b/mine', { login: 'sample', repo: 'a/b', slug: 'mine' }).domainLabel = 'sky-demo';

		let error: Error | null = null;
		try {
			planDeploy(store, 'sample', { sha: SHA, repo: 'artemiy-top/demo', domain: 'sky-demo' }, 'sky-public.ru');
		} catch (caught) {
			error = caught instanceof Error ? caught : new Error(String(caught));
		}
		expect(error).toMatchObject({
			status: 409,
			extra: { error: 'domain_taken', owner: 'other/sky-demo', domain: 'sky-demo.sky-public.ru' },
		});
		// своё приложение может менять свою метку
		const renamed = planDeploy(store, 'sample', { sha: SHA, repo: 'a/b', name: 'mine', domain: 'renamed' }, 'sky-public.ru');
		expect(renamed.domainLabel).toBe('renamed');
	});
});