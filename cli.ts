import { api } from '@/cli/client.ts';
import { init } from '@/cli/init.ts';
import { printTable } from '@/cli/output.ts';
import { student } from '@/cli/student.ts';

const USAGE = `sky-deploy — шлюз деплоя студенческих проектов

  bun cli.ts init                       поставить/обновить шлюз на сервере (SKY_COOLIFY_URL, SKY_COOLIFY_TOKEN)
  bun cli.ts student add <login> "Имя"  выдать ключ студенту
  bun cli.ts student list               список студентов
  bun cli.ts student revoke <login>     отозвать ключ
  bun cli.ts apps                       приложения на сервере
  bun cli.ts redeploy                   пересобрать шлюз после правок в репозитории

Командам student/apps/redeploy нужны SKY_DEPLOY_URL и SKY_DEPLOY_ADMIN_TOKEN (их печатает init).`;

async function apps(): Promise<void> {
	const list = await api<
		Array<{ login: string; repo: string; name: string; domain: string; image: string | null; lastDeployedAt: string | null }>
	>('/v1/admin/apps');
	if (list.length === 0) {
		console.log('Приложений пока нет.');
		return;
	}
	printTable(
		['login', 'repo', 'name', 'домен', 'образ', 'задеплоен'],
		list.map((app) => [app.login, app.repo, app.name, app.domain, app.image ?? '—', app.lastDeployedAt ?? '—']),
	);
}

async function redeploy(): Promise<void> {
	await api('/v1/admin/gate/redeploy', { method: 'POST' });
	console.log('Шлюз поставлен в очередь на пересборку в Coolify (код берётся из репозитория).');
}

async function main(argv: string[]): Promise<void> {
	const [command, ...rest] = argv;
	if (command === 'init') {
		return init();
	}
	if (command === 'student') {
		return student(rest);
	}
	if (command === 'apps') {
		return apps();
	}
	if (command === 'redeploy') {
		return redeploy();
	}
	if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
		console.log(USAGE);
		return;
	}
	console.error(`Неизвестная команда: ${command}`);
	console.error(USAGE);
	process.exit(1);
}

main(process.argv.slice(2)).catch((error: Error) => {
	console.error(error.message);
	process.exit(1);
});