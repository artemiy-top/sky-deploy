export function die(message: string): never {
	console.error(message);
	process.exit(1);
}

export function printTable(headers: string[], rows: string[][]): void {
	const width = headers.map((header, index) => Math.max(header.length, ...rows.map((row) => (row[index] ?? '').length)));
	const line = (cells: string[]) =>
		cells
			.map((cell, index) => cell.padEnd(width[index]))
			.join('  ')
			.trimEnd();
	console.log(line(headers));
	console.log(width.map((size) => '-'.repeat(size)).join('  '));
	for (const row of rows) {
		console.log(line(row));
	}
}