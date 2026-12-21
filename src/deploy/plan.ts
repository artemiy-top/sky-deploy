import type { JsonValue } from '@/json_value.ts';
import { LABEL_RE, REPO_RE, SHA_RE, slug } from '@/naming/index.ts';
import type { Store } from '@/state/index.ts';
import { DeployError } from './error.ts';

/** Содержимое заголовка X-Deploy-Spec. */
export type DeploySpec = {
	sha: string;
	repo: string;
	name?: string;
	domain?: string;
	port?: number;
	/** PostgreSQL создаётся шлюзом для каждого приложения; вход workflow игнорируется. */
	postgres?: boolean;
};

export type DeployPlan = {
	/** `${login}/${repo}/${slug}` */
	key: string;
	repo: string;
	slugName: string;
	/** Метка домена, без базового домена. */
	domainLabel: string;
	/** Метка + базовый домен, без схемы. */
	domain: string;
	url: string;
	/** Имя приложения в Coolify и репозиторий образа в Docker: `${login}/${slugName}`. */
	image: string;
	sha: string;
	port?: number;
	postgres: boolean;
};

/**
 * Шаги 1–2: валидация спецификации и захват домена — до чтения тела запроса.
 * Бросает DeployError со статусом 422 (invalid_spec) или 409 (domain_taken).
 */
export function planDeploy(store: Store, login: string, raw: JsonValue, baseDomain: string): DeployPlan {
	const invalid = (message: string) =>
		new DeployError(message, 'spec', { error: 'invalid_spec' }, 422);
	if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
		throw invalid('X-Deploy-Spec должен быть JSON-объектом {sha, repo, …}');
	}

	const sha = typeof raw.sha === 'string' ? raw.sha : null;
	if (sha === null || !SHA_RE.test(sha)) {
		throw invalid('sha должен быть hex-хешем коммита (7–40 символов)');
	}

	const repo = typeof raw.repo === 'string' ? raw.repo : null;
	if (repo === null || !REPO_RE.test(repo)) {
		throw invalid('repo должен быть вида owner/name');
	}

	const repoName = repo.slice(repo.lastIndexOf('/') + 1);
	const name = typeof raw.name === 'string' && raw.name !== '' ? raw.name : null;
	const slugName = slug(name ?? repoName);
	if (slugName === '') {
		throw invalid('Не получается имя из имени репозитория; укажите name');
	}

	const requested = typeof raw.domain === 'string' && raw.domain !== '' ? raw.domain : null;
	const domainLabel = requested ?? slugName;
	if (!LABEL_RE.test(domainLabel)) {
		throw invalid(`domain «${domainLabel}»: 1–63 символа [a-z0-9-], по краям буква или цифра`);
	}

	let port: number | null = null;
	if (raw.port !== undefined && raw.port !== null && raw.port !== 0) {
		if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
			throw invalid('port должен быть целым числом 0–65535 (0 — взять порт из EXPOSE)');
		}
		port = raw.port;
	}

	const key = `${login}/${repo.toLowerCase()}/${slugName}`;
	const domain = `${domainLabel}.${baseDomain}`;
	const owner = store.domainOwner(domainLabel);
	if (owner !== null && owner.key !== key) {
		throw new DeployError(
			`Домен ${domain} занят приложением ${owner.login}/${owner.slug}`,
			'spec',
			{ error: 'domain_taken', owner: `${owner.login}/${owner.slug}`, domain },
			409,
		);
	}

	const plan: DeployPlan = {
		key,
		repo,
		slugName,
		domainLabel,
		domain,
		url: `https://${domain}`,
		image: `${login}/${slugName}`,
		sha,
		postgres: true,
	};
	if (port !== null) {
		plan.port = port;
	}
	return plan;
}