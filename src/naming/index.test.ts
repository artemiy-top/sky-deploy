import { describe, expect, test } from 'bun:test';
import { LABEL_RE, LOGIN_RE, REPO_RE, SHA_RE, hashKey, newKey, randomHex, slug } from './index.ts';

describe('slug', () => {
	test('lowercases and folds separators', () => {
		expect(slug('Hacker')).toBe('hacker');
		expect(slug('My_App.v2')).toBe('my-app-v2');
		expect(slug('a-b---C_d')).toBe('a-b-c-d');
	});

	test('non-latin input yields an empty slug', () => {
		expect(slug('夏')).toBe('');
		expect(slug('')).toBe('');
	});

	test('is cut to 63 characters without a trailing dash', () => {
		expect(slug('a'.repeat(70))).toBe('a'.repeat(63));
		expect(slug('a-'.repeat(40))).toHaveLength(63);
		expect(slug('a-'.repeat(40)).endsWith('-')).toBe(false);
		expect(slug('a'.repeat(62) + '-' + 'b'.repeat(10))).toBe('a'.repeat(62));
	});

	test('always produces a valid domain label', () => {
		for (const input of ['Hacker', 'My_App.v2', 'a-'.repeat(40), '  --X--  ', '9', 'Èxàmplé']) {
			const label = slug(input);
			if (label !== '') {
				expect(label).toMatch(LABEL_RE);
			}
		}
	});
});

test('regexes', () => {
	expect(LOGIN_RE.test('sample')).toBe(true);
	expect(LOGIN_RE.test('a')).toBe(false);
	expect(LOGIN_RE.test('ab')).toBe(true);
	expect(LOGIN_RE.test('a'.repeat(32))).toBe(true);
	expect(LOGIN_RE.test('a'.repeat(33))).toBe(false);
	expect(LOGIN_RE.test('-abc')).toBe(false);
	expect(LOGIN_RE.test('ABC')).toBe(false);

	expect(SHA_RE.test('deadbeef')).toBe(true);
	expect(SHA_RE.test('a'.repeat(40))).toBe(true);
	expect(SHA_RE.test('abc')).toBe(false);
	expect(SHA_RE.test('ABCDEF1')).toBe(false);

	expect(REPO_RE.test('artemiy-top/sky-deploy')).toBe(true);
	expect(REPO_RE.test('a/b/c')).toBe(false);
	expect(REPO_RE.test('a/')).toBe(false);
	expect(REPO_RE.test('a b/c')).toBe(false);

	expect(LABEL_RE.test('a')).toBe(true);
	expect(LABEL_RE.test('a'.repeat(63))).toBe(true);
	expect(LABEL_RE.test('a'.repeat(64))).toBe(false);
	expect(LABEL_RE.test('-a')).toBe(false);
	expect(LABEL_RE.test('a-')).toBe(false);
});

test('keys', () => {
	expect(newKey()).toMatch(/^sky_[0-9a-f]{40}$/);
	expect(newKey()).not.toBe(newKey());
	expect(randomHex(16)).toMatch(/^[0-9a-f]{32}$/);
	expect(hashKey('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
});