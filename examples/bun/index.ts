import { sql } from 'bun';

const port = Number(process.env.PORT ?? 3000);

Bun.serve({
	port,
	async fetch(request) {
		const { pathname } = new URL(request.url);
		if (pathname === '/') {
			return new Response('hello from bun\n');
		}

		if (pathname === '/db') {
			if (process.env.DATABASE_URL === undefined) {
				return new Response('db=not_configured\n');
			}
			try {
				await sql`select 1 as ok`;
				return new Response('db=ok\n');
			} catch (error) {
				return new Response(`db=error ${error}\n`, { status: 500 });
			}
		}

		return new Response('not found\n', { status: 404 });
	},
});

console.log(`bun example listening on ${port}`);