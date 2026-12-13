import https from 'node:https';
import tls from 'node:tls';

/** Внешние эффекты конвейера: время и сеть. В тестах заменяется. */
export type DeployRuntime = {
	now(): number;
	sleep(ms: number): Promise<void>;
	/** Статус ответа или null — нет ответа. */
	httpsStatus(url: string): Promise<number | null>;
	/** true — цепочка сертификата для host валидна. */
	certificateValid(host: string): Promise<boolean>;
};

const PROBE_TIMEOUT_MS = 5_000;

function httpsStatus(url: string): Promise<number | null> {
	const { promise, resolve } = Promise.withResolvers<number | null>();
	const request = https.get(
		url,
		{ rejectUnauthorized: false, timeout: PROBE_TIMEOUT_MS, headers: { 'User-Agent': 'sky-deploy' } },
		(response) => {
			response.resume();
			resolve(response.statusCode ?? 0);
		},
	);
	request.on('timeout', () => request.destroy(new Error('timeout')));
	request.on('error', () => resolve(null));
	return promise;
}

function certificateValid(host: string): Promise<boolean> {
	const { promise, resolve } = Promise.withResolvers<boolean>();
	const socket = tls.connect({ host, port: 443, servername: host, timeout: PROBE_TIMEOUT_MS }, () => {
		resolve(socket.authorized);
		socket.end();
	});
	socket.on('timeout', () => {
		socket.destroy();
		resolve(false);
	});
	socket.on('error', () => resolve(false));
	return promise;
}

export const defaultRuntime: DeployRuntime = {
	now: () => Date.now(),
	sleep: (ms) => Bun.sleep(ms),
	httpsStatus,
	certificateValid,
};