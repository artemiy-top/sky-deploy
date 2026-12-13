import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hashKey } from '@/naming/index.ts';
import { StateError, Store } from './index.ts';

let dir: string;
let file: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'sky-state-'));
	file = join(dir, 'state.json');
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('Store', () => {
	test('no file is an empty state; save() writes mode 0600 without a leftover tmp', () => {
		const store = Store.load(file);
		expect(store.students).toEqual([]);
		expect(store.apps).toEqual([]);

		store.addStudent({ login: 'sample', name: 'Sample', keyHash: hashKey('sky_1'), createdAt: 't0' });

		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(existsSync(`${file}.tmp`)).toBe(false);
	});

	test('broken or unknown state is an error, never a silent reset', () => {
		writeFileSync(file, '{oops');
		expect(() => Store.load(file)).toThrow(StateError);
		writeFileSync(file, JSON.stringify({ version: 2, students: [], apps: {} }));
		expect(() => Store.load(file)).toThrow(StateError);
	});

	test('state survives reload', () => {
		const store = Store.load(file);
		store.addStudent({ login: 'sample', name: 'Sample', keyHash: hashKey('sky_1'), createdAt: 't0' });
		const record = store.ensureApp('sample/a/b/c', { login: 'sample', repo: 'a/b', slug: 'c' });
		record.appUuid = 'u1';
		record.db = { uuid: 'db1', password: 'pw' };
		store.save();
		expect(store.revokeStudent('sample', 't1')).toBe(true);

		const reloaded = Store.load(file);
		expect(reloaded.students[0]).toEqual({
			login: 'sample',
			name: 'Sample',
			keyHash: hashKey('sky_1'),
			createdAt: 't0',
			revokedAt: 't1',
		});
		expect(reloaded.app('sample/a/b/c')).toEqual({
			key: 'sample/a/b/c',
			login: 'sample',
			repo: 'a/b',
			slug: 'c',
			domainLabel: 'c',
			appUuid: 'u1',
			db: { uuid: 'db1', password: 'pw' },
		});
		expect(reloaded.domainOwner('c')).toBe(reloaded.app('sample/a/b/c'));
		expect(reloaded.domainOwner('nope')).toBeNull();
	});

	test('ensureApp returns the same record on every call', () => {
		const store = Store.load(file);
		const init = { login: 'sample', repo: 'a/b', slug: 'c' };
		expect(store.ensureApp('sample/a/b/c', init)).toBe(store.ensureApp('sample/a/b/c', init));
		expect(store.apps).toHaveLength(1);
	});

	test('studentByKey matches only the exact key hash', () => {
		const store = Store.load(file);
		store.addStudent({ login: 'sample', name: 'Sample', keyHash: hashKey('sky_right'), createdAt: 't0' });
		expect(store.studentByKey(hashKey('sky_right'))).toMatchObject({ login: 'sample' });
		expect(store.studentByKey(hashKey('sky_wrong'))).toBeNull();
		expect(store.studentByKey(hashKey('sky_righ'))).toBeNull();
	});

	test('revokeStudent of unknown login is false', () => {
		expect(Store.load(file).revokeStudent('nobody', 't1')).toBe(false);
	});
});