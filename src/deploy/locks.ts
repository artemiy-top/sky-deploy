const locks = new Map<string, Promise<void>>();

/** Очередь по ключу: run стартует после завершения предыдущего (любым исходом). Блокировки не вкладываются. */
export function withLock<T>(key: string, run: () => Promise<T>): Promise<T> {
	const previous = locks.get(key) ?? Promise.resolve();
	const current = previous.then(run, run);
	const settled = current.then(
		() => undefined,
		() => undefined,
	);
	locks.set(key, settled);
	settled.then(() => {
		if (locks.get(key) === settled) {
			locks.delete(key);
		}
	});
	return current;
}