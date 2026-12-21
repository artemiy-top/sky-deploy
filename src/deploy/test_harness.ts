import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig, type Config } from '@/config/index.ts';
import { CoolifyError, type DeploymentInfo } from '@/coolify/index.ts';
import { DockerError, TooLargeError, type Docker } from '@/docker/index.ts';
import type { JsonObject } from '@/json_value.ts';
import { hashKey } from '@/naming/index.ts';
import { Store, type Student } from '@/state/index.ts';
import type { DeployCoolify, DeployEvent } from './deps.ts';
import { runDeploy } from './index.ts';
import { planDeploy, type DeploySpec } from './plan.ts';
import type { DeployRuntime } from './runtime.ts';

export const SHA = 'a1b2c3d';
export const KEY = 'sample/artemiy-top/demo/demo';
export const IMAGE = 'sample/demo';
export const APP_URL = 'https://demo.sky-public.ru';

const BASE = {
	SKY_COOLIFY_URL: 'https://coolify.test',
	SKY_COOLIFY_TOKEN: 'token',
	SKY_SERVER_UUID: 'srv',
	SKY_PROJECT_UUID: 'prj',
	SKY_ADMIN_TOKEN: 'admin',
	SKY_BASE_DOMAIN: 'sky-public.ru',
	SKY_PUBLIC_URL: 'https://deploy.sky-public.ru',
	SKY_PROBE_TIMEOUT_SEC: '1',
	SKY_DEPLOY_TIMEOUT_SEC: '1',
	SKY_MAX_IMAGE_BYTES: '1024',
};

const STUDENT: Student = { login: 'sample', name: 'Sample', keyHash: hashKey('sky_x'), createdAt: 't0' };

export type ArchiveContents = { ref: string; ports: number[] };

export interface FakeDocker {
	docker: Docker;
	/** ref → порты */
	images: Map<string, number[]>;
	setArchive(contents: ArchiveContents | null): void;
}

export interface FakeCoolify {
	coolify: DeployCoolify;
	/** uuid → тело создания */
	apps: Map<string, JsonObject>;
	/** uuid приложения → ключ → значение */
	envs: Map<string, Map<string, string>>;
	databases: Set<string>;
	calls: string[];
	behaviour: { statuses: string[]; createStatus: number; patchStatus: number; containerLogs: string };
}

export interface Harness {
	dir: string;
	config: Config;
	run(spec?: Partial<DeploySpec>, body?: ReadableStream<Uint8Array>): Promise<DeployEvent[]>;
	docker: FakeDocker;
	coolify: FakeCoolify;
	store: Store;
	setProbe(status: number | null): void;
	setCertificate(valid: boolean): void;
}

export const archive = (bytes = 1_024) => new Blob([new Uint8Array(bytes)]).stream();

/** Один оборот цикла событий: все уже поставленные микро-задачи выполнены. */
export const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

export const result = (events: DeployEvent[]) => events.at(-1) ?? {};

const dirs: string[] = [];

export function cleanupDirs(): void {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
}

function fakeDocker(): FakeDocker {
	const images = new Map<string, number[]>();
	let archiveContents: ArchiveContents | null = { ref: `deploy-app:${SHA}`, ports: [3000] };
	const docker: Docker = {
		async load(body, maxBytes) {
			let bytes = 0;
			for await (const chunk of body) {
				bytes += chunk.length;
			}
			if (bytes > maxBytes) {
				throw new TooLargeError(maxBytes);
			}
			if (archiveContents !== null) {
				images.set(archiveContents.ref, archiveContents.ports);
			}
			return `Loaded image: ${archiveContents === null ? '' : archiveContents.ref}`;
		},
		async inspect(ref) {
			const ports = images.get(ref);
			return ports === undefined ? null : { id: `sha256:${ref}`, exposedPorts: ports };
		},
		async tag(sourceRef, repo, tag) {
			const ports = images.get(sourceRef);
			if (ports === undefined) {
				throw new DockerError(404, `No such image: ${sourceRef}`);
			}
			images.set(`${repo}:${tag}`, ports);
		},
		async tags(repo) {
			return [...images.keys()].filter((ref) => ref.startsWith(`${repo}:`));
		},
		async remove(ref) {
			images.delete(ref);
		},
		async writeHostFile() {
			// тесты не пишут на хост: достаточно, что вызов проходит без ошибки
		},
		async diskUsage() {
			return { images: 0, containers: 0, volumes: 0, buildCache: 0 };
		},
	};
	return {
		docker,
		images,
		setArchive: (contents) => {
			archiveContents = contents;
		},
	};
}

function fakeCoolify(): FakeCoolify {
	const apps = new Map<string, JsonObject>();
	const envs = new Map<string, Map<string, string>>();
	const databases = new Set<string>();
	const calls: string[] = [];
	const behaviour = {
		statuses: ['finished'],
		createStatus: 201,
		patchStatus: 200,
		containerLogs: 'Error: listen EADDRINUSE',
	};
	let counter = 0;
	const statusError = (status: number) =>
		new CoolifyError(status, { message: 'Domain conflicts detected.', conflicts: [{ fqdn: 'other.sky-public.ru' }] });

	const coolify: DeployCoolify = {
		async createApp(body) {
			calls.push('createApp');
			if (behaviour.createStatus !== 201) {
				throw statusError(behaviour.createStatus);
			}
			const uuid = `uuid-${++counter}`;
			apps.set(uuid, body);
			envs.set(uuid, new Map());
			return { uuid };
		},
		async patchApp(uuid, body) {
			calls.push('patchApp');
			if (behaviour.patchStatus !== 200) {
				throw statusError(behaviour.patchStatus);
			}
			Object.assign(apps.get(uuid) ?? {}, body);
			return { uuid };
		},
		async envs(uuid) {
			return [...(envs.get(uuid) ?? [])].map(([key, value]) => ({ uuid: key, key, value, is_preview: false }));
		},
		async createEnv(uuid, key, value) {
			calls.push('createEnv');
			envs.get(uuid)?.set(key, value);
			return null;
		},
		async patchEnv(uuid, key, value) {
			calls.push('patchEnv');
			envs.get(uuid)?.set(key, value);
			return null;
		},
		async createPostgres(body) {
			calls.push('createPostgres');
			const uuid = `uuid-${++counter}`;
			databases.add(uuid);
			apps.set(uuid, body);
			return { uuid };
		},
		async database(uuid) {
			if (!databases.has(uuid)) {
				throw new CoolifyError(404, { message: 'Database not found.' });
			}
			return null;
		},
		async deploy(uuid) {
			calls.push('deploy');
			return `dep-${uuid}`;
		},
		async deployment(): Promise<DeploymentInfo> {
			return {
				status: behaviour.statuses.shift() ?? 'finished',
				logs: JSON.stringify([{ output: 'pull ok' }, { output: 'hidden', hidden: true }, { output: 'Failed to start' }]),
			};
		},
		async logs() {
			return { logs: behaviour.containerLogs };
		},
	};
	return { coolify, apps, envs, databases, calls, behaviour };
}

export function harness(): Harness {
	const dir = mkdtempSync(join(tmpdir(), 'sky-deploy-'));
	dirs.push(dir);
	const docker = fakeDocker();
	const coolify = fakeCoolify();
	const store = Store.load(join(dir, 'state.json'));
	const config = loadConfig(BASE);
	let probeStatus: number | null = 200;
	let certificate = true;
	let now = 0;
	const runtime: DeployRuntime = {
		now: () => now,
		sleep: async (ms) => {
			now += ms;
		},
		httpsStatus: async () => probeStatus,
		certificateValid: async () => certificate,
	};

	async function run(spec: Partial<DeploySpec> = {}, body: ReadableStream<Uint8Array> = archive()) {
		const plan = planDeploy(store, STUDENT.login, { sha: SHA, repo: 'artemiy-top/demo', ...spec }, config.baseDomain);
		const events: DeployEvent[] = [];
		await runDeploy({
			store,
			coolify: coolify.coolify,
			docker: docker.docker,
			config,
			student: STUDENT,
			plan,
			body,
			emit: (event) => events.push(event),
			log: () => undefined,
			runtime,
		});
		return events;
	}

	return {
		dir,
		config,
		run,
		docker,
		coolify,
		store,
		setProbe: (status) => {
			probeStatus = status;
		},
		setCertificate: (valid) => {
			certificate = valid;
		},
	};
}