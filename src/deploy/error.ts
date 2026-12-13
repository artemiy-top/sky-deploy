import type { JsonObject } from '@/json_value.ts';

/**
 * Ошибка деплоя. Со status — ответ до открытия потока (422, 409);
 * без status — событие result внутри NDJSON-потока.
 */
export class DeployError extends Error {
	constructor(
		message: string,
		readonly stage: string,
		readonly extra: JsonObject = {},
		readonly status?: number,
	) {
		super(message);
		this.name = 'DeployError';
	}
}