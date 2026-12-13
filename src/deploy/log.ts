import type { JsonValue } from '@/json_value.ts';

export const LOG_TAIL_LINES = 80;

/** Последние строки лога. Логи деплоя Coolify хранит JSON-массивом записей {output, hidden, …}. */
export function logTail(logs: string | null, lines = LOG_TAIL_LINES): string {
	if (logs === null || logs === '') {
		return '';
	}
	let parsed: JsonValue = null;
	try {
		parsed = JSON.parse(logs);
	} catch {
		parsed = null;
	}
	const rows = Array.isArray(parsed) ? parsed.flatMap(entryOf) : logs.split('\n');
	return rows.filter((row) => row.trim() !== '').slice(-lines).join('\n');
}

function entryOf(entry: JsonValue): string[] {
	if (entry === null || typeof entry !== 'object' || Array.isArray(entry) || !('output' in entry)) {
		return [];
	}
	if ('hidden' in entry && entry.hidden === true) {
		return [];
	}
	return typeof entry.output === 'string' ? entry.output.trim().split('\n') : [];
}