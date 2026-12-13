import type { CoolifyApi, DeploymentInfo } from '@/coolify/index.ts';
import { logTail } from './log.ts';
import type { DeployRuntime } from './runtime.ts';

const TERMINAL_STATUS: Record<string, true> = {
	finished: true,
	failed: true,
	'cancelled-by-user': true,
	skipped: true,
};

/** Опрос статуса деплоя каждые 3 с до терминального статуса или таймаута. */
export async function waitDeployment(
	runtime: DeployRuntime,
	coolify: Pick<CoolifyApi, 'deployment'>,
	uuid: string,
	timeoutSec: number,
): Promise<{ status: string; logs: string }> {
	const deadline = runtime.now() + timeoutSec * 1000;
	let last: DeploymentInfo = {};
	for (;;) {
		last = await coolify.deployment(uuid);
		const status = last.status ?? '';
		if (TERMINAL_STATUS[status] === true) {
			return { status, logs: logTail(last.logs ?? null) };
		}
		if (runtime.now() >= deadline) {
			return { status: 'timeout', logs: logTail(last.logs ?? null) };
		}
		await runtime.sleep(3_000);
	}
}