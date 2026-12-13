import { api, baseDomain, gateRepo, requiredEnv } from './client.ts';
import { die, printTable } from './output.ts';

/** Выдать ключ студенту. */
async function add(args: string[]): Promise<void> {
	const [login, name] = args;
	if (login === undefined || name === undefined) {
		die('Использование: bun cli.ts student add <login> "<Имя>"');
	}
	const created = await api<{ login: string; name: string; key: string }>('/v1/admin/students', {
		method: 'POST',
		body: { login, name },
	});
	const url = requiredEnv('SKY_DEPLOY_URL').replace(/\/+$/, '');
	console.log(`
Студент ${created.login} (${created.name}) создан. Ключ показывается один раз:

  DEPLOY_KEY=${created.key}

Что сказать студенту:
  1. Settings → Secrets and variables → Actions → New repository secret: имя DEPLOY_KEY, значение — ключ выше.
  2. Файл .github/workflows/deploy.yml:
     jobs:
       deploy:
         uses: ${gateRepo()}/.github/workflows/deploy.yml@v1
         secrets:
           deploy-key: \${{ secrets.DEPLOY_KEY }}
  3. Запушить: приложение появится на https://<имя-репозитория>.${baseDomain()}
     (шлюз: ${url}, шаблоны Dockerfile — ${gateRepo()}/tree/master/examples)
`);
}

async function list(): Promise<void> {
	const students = await api<Array<{ login: string; name: string; createdAt: string; revokedAt: string | null }>>(
		'/v1/admin/students',
	);
	if (students.length === 0) {
		console.log('Студентов пока нет: bun cli.ts student add <login> "<Имя>"');
		return;
	}
	printTable(
		['login', 'имя', 'создан', 'отозван'],
		students.map((entry) => [entry.login, entry.name, entry.createdAt, entry.revokedAt ?? '—']),
	);
}

async function revoke(args: string[]): Promise<void> {
	const [login] = args;
	if (login === undefined) {
		die('Использование: bun cli.ts student revoke <login>');
	}
	const revoked = await api<{ login: string; revokedAt: string }>(`/v1/admin/students/${encodeURIComponent(login)}`, {
		method: 'DELETE',
	});
	console.log(`Ключ ${revoked.login} отозван (${revoked.revokedAt}). Приложения студента не тронуты.`);
}

export async function student(args: string[]): Promise<void> {
	const [subcommand, ...rest] = args;
	if (subcommand === 'add') {
		return add(rest);
	}
	if (subcommand === 'list') {
		return list();
	}
	if (subcommand === 'revoke') {
		return revoke(rest);
	}
	die(`Неизвестная подкоманда: student ${subcommand ?? ''}`);
}