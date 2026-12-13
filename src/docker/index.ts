import http from 'node:http';
import { Readable, Transform } from 'node:stream';
import type { ReadableStream as NodeReadableStream } from 'node:stream/web';
import type { JsonValue } from '@/json_value.ts';

export class DockerError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = 'DockerError';
	}
}

export class TooLargeError extends Error {
	constructor(readonly maxBytes: number) {
		super(`архив образа больше лимита ${maxBytes} байт`);
		this.name = 'TooLargeError';
	}
}

export type InspectedImage = { id: string; exposedPorts: number[] };

/** Клиент Docker Engine API через unix-сокет. Bun не умеет HTTP по unix-сокету, поэтому node:http. */
export interface Docker {
	/** POST /images/load. Тело проводится через счётчик; при превышении лимита запрос обрывается (TooLargeError). */
	load(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string>;
	/** null, если образа нет (404). Порты — из ключей Config.ExposedPorts ("3000/tcp" → 3000). */
	inspect(ref: string): Promise<InspectedImage | null>;
	tag(sourceRef: string, repo: string, tag: string): Promise<void>;
	/** Все теги репозитория вида login/slug. */
	tags(repo: string): Promise<string[]>;
	/** Ошибки игнорируются: тег может быть уже снят или занят контейнером. */
	remove(ref: string): Promise<void>;
	/** Расход места Docker'ом на сервере (GET /system/df), байты. */
	diskUsage(): Promise<DockerDiskUsage>;
}

export type DockerDiskUsage = { images: number; containers: number; volumes: number; buildCache: number };

const enc = encodeURIComponent;

/** Строковое поле JSON-тела либо null. */
function field(body: JsonValue, name: string): string | null {
	if (typeof body !== 'object' || body === null || Array.isArray(body) || !(name in body)) {
		return null;
	}
	return String(body[name]);
}

/** Последняя значимая строка потока ответа Docker ("stream" или "status"). */
function lastLine(text: string): { status: string | null; stream: string | null; error: string | null; raw: string } {
	const raw = text.split(/\r?\n/).filter(Boolean).at(-1) ?? '';
	const parsed: JsonValue = JSON.parse(raw === '' ? 'null' : raw);
	return { status: field(parsed, 'status'), stream: field(parsed, 'stream'), error: field(parsed, 'error'), raw };
}

export function createDocker(socketPath: string): Docker {
	function request(method: string, path: string): Promise<{ status: number; text: string }> {
		const { promise, resolve, reject } = Promise.withResolvers<{ status: number; text: string }>();
		const request = http.request({ socketPath, method, path }, (response) => {
			let text = '';
			response.setEncoding('utf8');
			response.on('data', (chunk: string) => {
				text += chunk;
			});
			response.on('error', reject);
			response.on('end', () => resolve({ status: response.statusCode ?? 0, text }));
		});
		request.on('error', reject);
		request.end();
		return promise;
	}

	async function call<T>(method: string, path: string): Promise<T> {
		const { status, text } = await request(method, path);
		if (status < 200 || status >= 300) {
			throw new DockerError(status, field(JSON.parse(text), 'message') ?? text);
		}
		return (text === '' ? undefined : JSON.parse(text)) as T;
	}

	function load(body: ReadableStream<Uint8Array>, maxBytes: number): Promise<string> {
		const { promise, resolve, reject } = Promise.withResolvers<string>();
		let settled = false;
		const fail = (error: Error) => {
			if (settled) {
				return;
			}
			settled = true;
			reject(error);
		};
		const request = http.request({
			socketPath,
			method: 'POST',
			path: '/images/load?quiet=1',
			headers: { 'Content-Type': 'application/x-tar' },
		});
		// Тело запроса Bun — веб-тип ReadableStream; fromWeb ждёт структурно идентичный тип из node:stream/web.
		const webBody: NodeReadableStream<Uint8Array> = body as unknown as NodeReadableStream<Uint8Array>;
		const source = Readable.fromWeb(webBody);
		let seen = 0;
		const counter = new Transform({
			transform(chunk: Buffer, _encoding, callback) {
				seen += chunk.length;
				if (seen > maxBytes) {
					callback(new TooLargeError(maxBytes));
					return;
				}
				callback(null, chunk);
			},
		});
		request.on('response', (response) => {
			let text = '';
			response.setEncoding('utf8');
			response.on('data', (chunk: string) => {
				text += chunk;
			});
			response.on('error', fail);
			response.on('end', () => {
				const last = lastLine(text);
				const status = response.statusCode ?? 0;
				if (status < 200 || status >= 300 || last.error !== null) {
					fail(new DockerError(status, last.error ?? last.stream ?? text));
					return;
				}
				if (settled) {
					return;
				}
				settled = true;
				resolve((last.stream ?? last.status ?? last.raw).trim());
			});
		});
		counter.on('error', (error: Error) => {
			fail(error);
			source.destroy();
			request.destroy();
		});
		request.on('error', fail);
		source.on('error', fail);
		source.pipe(counter).pipe(request);
		return promise;
	}

	return {
		load,

		async inspect(ref) {
			try {
				const image = await call<{ Id: string; Config?: { ExposedPorts?: Record<string, JsonValue> } }>(
					'GET',
					`/images/${enc(ref)}/json`,
				);
				const ports = Object.keys(image.Config?.ExposedPorts ?? {})
					.map((key) => Number(key.split('/')[0]))
					.filter((port) => Number.isInteger(port) && port > 0);
				return { id: image.Id, exposedPorts: [...new Set(ports)] };
			} catch (error) {
				if (error instanceof DockerError && error.status === 404) {
					return null;
				}
				throw error;
			}
		},

		tag: (sourceRef, repo, tag) =>
			call('POST', `/images/${enc(sourceRef)}/tag?repo=${enc(repo)}&tag=${enc(tag)}`),

		async tags(repo) {
			const filters = enc(JSON.stringify({ reference: [repo] }));
			const images = await call<Array<{ RepoTags?: string[] | null }>>('GET', `/images/json?filters=${filters}`);
			// Фильтр Docker ищет по шаблону; префикс гарантирует, что чужой тег не будет удалён.
			return images.flatMap((image) => image.RepoTags ?? []).filter((ref) => ref.startsWith(`${repo}:`));
		},

		async remove(ref) {
			try {
				await call('DELETE', `/images/${enc(ref)}?force=1`);
			} catch {
				// намеренно игнорируется: чистка старых тегов не должна ронять деплой
			}
		},

		async diskUsage() {
			const usage = await call<{
				LayersSize?: number;
				Containers?: Array<{ SizeRw?: number }>;
				Volumes?: Array<{ UsageData?: { Size?: number } }>;
				BuildCache?: Array<{ Size?: number }>;
			}>('GET', '/system/df');
			const sum = <T>(items: T[] | undefined, size: (item: T) => number) =>
				(items ?? []).reduce((total, item) => total + (size(item) ?? 0), 0);
			return {
				images: usage.LayersSize ?? 0,
				containers: sum(usage.Containers, (container) => container.SizeRw ?? 0),
				volumes: sum(usage.Volumes, (volume) => volume.UsageData?.Size ?? 0),
				buildCache: sum(usage.BuildCache, (entry) => entry.Size ?? 0),
			};
		},
	};
}