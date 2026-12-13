import { CoolifyError, describeBody } from '@/coolify/index.ts';
import { DockerError } from '@/docker/index.ts';
import type { JsonObject } from '@/json_value.ts';
import { DeployError } from './error.ts';
import type { DeployPlan } from './plan.ts';

/** Событие result failed: код ошибки, читаемое сообщение и детали для лога CI. */
export function failure(error: Error, stage: string, plan: DeployPlan): JsonObject {
	if (error instanceof DeployError) {
		const { error: code, ...extra } = error.extra;
		return {
			event: 'result',
			status: 'failed',
			stage: error.stage,
			error: code ?? error.stage,
			message: error.message,
			...extra,
		};
	}
	if (error instanceof CoolifyError) {
		const body = error.body;
		const conflicts =
			error.status === 409 && body !== null && typeof body === 'object' && !Array.isArray(body) && body.conflicts !== undefined
				? body.conflicts
				: null;
		return {
			event: 'result',
			status: 'failed',
			stage,
			error: conflicts !== null ? 'domain_taken' : 'coolify',
			message: `Coolify: ${describeBody(error.body)}`,
			coolify_status: error.status,
			...(conflicts !== null ? { conflicts, domain: plan.domain } : {}),
		};
	}
	if (error instanceof DockerError) {
		return {
			event: 'result',
			status: 'failed',
			stage,
			error: 'docker',
			message: `Docker: ${error.message}`,
			docker_status: error.status,
		};
	}
	return { event: 'result', status: 'failed', stage: 'internal', error: 'internal', message: String(error) };
}