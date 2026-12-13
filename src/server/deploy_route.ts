import type { Config } from '@/config/index.ts';
import type { CoolifyApi } from '@/coolify/index.ts';
import { DeployError, planDeploy, runDeploy, type DeployEvent, type DeployPlan } from '@/deploy/index.ts';
import type { Docker } from '@/docker/index.ts';
import type { JsonValue } from '@/json_value.ts';
import type { Store, Student } from '@/state/index.ts';
import { json } from './reply.ts';

export type DeployRouteOptions = {
	config: Config;
	store: Store;
	coolify?: CoolifyApi;
	docker?: Docker;
	student: Student;
};

/** Проверки до чтения тела: 422, 409. Дальше ответ — поток NDJSON с событиями конвейера. */
export function handleDeploy(request: Request, options: DeployRouteOptions): Response {
	const { config, store, student } = options;

	let spec: JsonValue = null;
	try {
		spec = JSON.parse(request.headers.get('x-deploy-spec') ?? '');
	} catch {
		spec = null; // planDeploy ответит 422
	}

	let plan: DeployPlan;
	try {
		plan = planDeploy(store, student.login, spec, config.baseDomain);
	} catch (error) {
		if (error instanceof DeployError && error.status !== undefined) {
			const { error: code, ...extra } = error.extra;
			return json(error.status, { error: code ?? 'invalid_spec', message: error.message, ...extra });
		}
		throw error;
	}

	const body = request.body;
	if (body === null) {
		return json(422, { error: 'invalid_spec', message: 'Нет тела запроса — нужен архив docker save' });
	}
	if (options.coolify === undefined || options.docker === undefined) {
		return json(503, { error: 'unavailable', message: 'Шлюз запущен без доступа к Docker и Coolify' });
	}
	const { coolify, docker } = options;

	const encoder = new TextEncoder();
	let gone = false;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			const emit = (event: DeployEvent) => {
				if (gone) {
					return;
				}
				try {
					controller.enqueue(encoder.encode(JSON.stringify(event) + '\n'));
				} catch {
					gone = true; // клиент ушёл: деплой доводим до конца молча
				}
			};
			runDeploy({
				store,
				coolify,
				docker,
				config,
				student,
				plan,
				body,
				emit,
				log: (line) => console.error(line),
			})
				.then(
					() => undefined,
					(error: Error) => {
						// runDeploy не отвергает; страховка от регрессии.
						console.error(error);
						emit({ event: 'result', status: 'failed', stage: 'internal', error: 'internal', message: String(error) });
					},
				)
				.finally(() => {
					if (gone) {
						return;
					}
					try {
						controller.close();
					} catch {
						gone = true;
					}
				});
		},
		cancel() {
			gone = true;
		},
	});
	return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/x-ndjson' } });
}