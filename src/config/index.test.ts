import { describe, expect, test } from 'bun:test';
import { ConfigError, loadConfig } from './index.ts';

const REQUIRED = {
	SKY_COOLIFY_URL: 'https://coolify.sky-server.ru/',
	SKY_COOLIFY_TOKEN: 'token',
	SKY_SERVER_UUID: 'server',
	SKY_PROJECT_UUID: 'project',
	SKY_ADMIN_TOKEN: 'admin',
	SKY_BASE_DOMAIN: '.sky-public.ru.',
	SKY_PUBLIC_URL: 'https://deploy.sky-public.ru/',
};

describe('loadConfig', () => {
	test('applies defaults and strips slashes around URLs', () => {
		const config = loadConfig(REQUIRED);
		expect(config.coolifyUrl).toBe('https://coolify.sky-server.ru');
		expect(config.publicUrl).toBe('https://deploy.sky-public.ru');
		expect(config.baseDomain).toBe('sky-public.ru');
		expect(config.envName).toBe('production');
		expect(config.dockerSocket).toBe('/var/run/docker.sock');
		expect(config.stateFile).toBe('/data/state.json');
		expect(config.postgresImage).toBe('postgres:18-alpine');
		expect(config.maxImageBytes).toBe(2147483648);
		expect(config.deployTimeoutSec).toBe(600);
		expect(config.probeTimeoutSec).toBe(120);
		expect(config.gateAppUuid).toBeUndefined();
	});

	test('names every missing required variable', () => {
		let message = '';
		try {
			loadConfig({ SKY_BASE_DOMAIN: 'sky-public.ru' });
		} catch (error) {
			expect(error).toBeInstanceOf(ConfigError);
			if (error instanceof ConfigError) {
				message = error.message;
			}
		}
		for (const name of Object.keys(REQUIRED)) {
			expect(message.includes(name)).toBe(name !== 'SKY_BASE_DOMAIN');
		}
	});

	test('rejects numeric variables that are not positive integers', () => {
		expect(() => loadConfig({ ...REQUIRED, SKY_DEPLOY_TIMEOUT_SEC: '0' })).toThrow(ConfigError);
		expect(() => loadConfig({ ...REQUIRED, SKY_MAX_IMAGE_BYTES: '2g' })).toThrow(ConfigError);
	});
});