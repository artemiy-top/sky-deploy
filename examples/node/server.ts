import http from 'node:http';

const port = Number(process.env.PORT ?? 3000);

const server: http.Server = http.createServer((request, response) => {
	response.setHeader('Content-Type', 'text/plain');
	if (request.url === '/') {
		response.end('hello from node\n');
		return;
	}
	response.statusCode = 404;
	response.end('not found\n');
});

server.listen(port, () => {
	console.log(`node example listening on ${port}`);
});