export const LOGIN_RE = /^[a-z0-9][a-z0-9-]{0,30}[a-z0-9]$/;
export const SHA_RE = /^[0-9a-f]{7,40}$/;
export const REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
export const LABEL_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
export const LABEL_MAX = 63;

/** Доменная метка: lowercase, всё вне [a-z0-9] → «-», до 63 символов, без «-» по краям. */
export function slug(input: string): string {
	let label = input.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
	if (label.length > LABEL_MAX) {
		label = label.slice(0, LABEL_MAX).replace(/-+$/, '');
	}
	return label;
}

export function randomHex(bytes: number): string {
	const buffer = new Uint8Array(bytes);
	crypto.getRandomValues(buffer);
	return Array.from(buffer, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Ключ студента: показывается один раз, в состоянии хранится только хеш. */
export function newKey(): string {
	return `sky_${randomHex(20)}`;
}

export function hashKey(key: string): string {
	return new Bun.CryptoHasher('sha256').update(key).digest('hex');
}