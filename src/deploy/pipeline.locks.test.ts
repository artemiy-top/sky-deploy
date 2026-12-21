import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { cleanupDirs, flush, harness, IMAGE, result, type Harness } from './test_harness.ts';

afterEach(cleanupDirs);

describe('runDeploy locks', () => {
	let h: Harness;
	beforeEach(() => {
		h = harness();
	});

	test('same image: the second upload is not read until the first one is loaded', async () => {
		const gate = Promise.withResolvers<void>();
		const firstLoadStarted = Promise.withResolvers<void>();
		const first = { done: false };
		const secondLoadSawFirstDone: boolean[] = [];
		let loads = 0;
		const original = h.docker.docker.load;
		h.docker.docker.load = async (body, maxBytes) => {
			const mine = ++loads;
			secondLoadSawFirstDone.push(first.done);
			if (mine === 1) {
				firstLoadStarted.resolve();
				await gate.promise;
			}
			const summary = await original(body, maxBytes);
			if (mine === 1) {
				first.done = true;
			}
			return summary;
		};

		const one = h.run({ name: 'one' });
		try {
			await firstLoadStarted.promise; // первый деплой держит блокировку образа
			const two = h.run({ name: 'two' });
			await flush();
			expect(loads).toBe(1);

			gate.resolve();
			const [left, right] = await Promise.all([one, two]);
			expect(secondLoadSawFirstDone).toEqual([false, true]);
			expect(result(left)).toMatchObject({ status: 'ok', app: 'uuid-1' });
			expect(result(right)).toMatchObject({ status: 'ok', app: 'uuid-3' });
		} finally {
			gate.resolve(); // упавший expect не должен оставлять блокировку занятой для следующих тестов
		}
	});

	test('same app: a second deploy waits for the first to finish', async () => {
		const gate = Promise.withResolvers<void>();
		const firstDeployStarted = Promise.withResolvers<void>();
		let deploys = 0;
		h.coolify.coolify.deploy = async (uuid) => {
			h.coolify.calls.push('deploy');
			if (++deploys === 1) {
				firstDeployStarted.resolve();
				await gate.promise;
			}
			return `dep-${uuid}`;
		};

		h.docker.setArchive({ ref: 'deploy-app:1111111', ports: [3000] });
		const one = h.run({ sha: '1111111' });
		try {
			await firstDeployStarted.promise; // первый деплой держит блокировку приложения
			h.docker.setArchive({ ref: 'deploy-app:2222222', ports: [3000] });
			const two = h.run({ sha: '2222222' });
			await flush();
			expect(h.coolify.calls).toEqual(['createApp', 'createPostgres', 'createEnv', 'deploy']);

			gate.resolve();
			const [left, right] = await Promise.all([one, two]);
			expect(result(left)).toMatchObject({ status: 'ok', image: `${IMAGE}:1111111` });
			expect(result(right)).toMatchObject({ status: 'ok', image: `${IMAGE}:2222222` });
			expect(h.coolify.calls).toEqual(['createApp', 'createPostgres', 'createEnv', 'deploy', 'patchApp', 'deploy']);
		} finally {
			gate.resolve();
		}
	});

	test('unexpected exception is reported as stage=internal', async () => {
		h.coolify.coolify.patchApp = async () => {
			throw new TypeError('boom');
		};
		await h.run();
		const events = await h.run();
		expect(result(events)).toMatchObject({ status: 'failed', stage: 'internal', error: 'internal', message: 'TypeError: boom' });
	});
});