import { timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, watch, writeFileSync, type FSWatcher } from 'node:fs';
import { dirname } from 'node:path';

export type Student = {
	login: string;
	name: string;
	keyHash: string;
	createdAt: string;
	revokedAt?: string;
};

export type DatabaseRecord = { uuid: string; password: string };

export type AppRecord = {
	/** `${login}/${repo.toLowerCase()}/${slug}` */
	key: string;
	login: string;
	repo: string;
	slug: string;
	domainLabel: string;
	appUuid?: string;
	port?: number;
	db?: DatabaseRecord;
	lastSha?: string;
	lastDeployedAt?: string;
};

export type State = { version: 1; students: Student[]; apps: Record<string, AppRecord> };

export class StateError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'StateError';
	}
}

/**
 * Состояние шлюза: студенты и приложения. Единственный источник истины, файл — /data/state.json.
 *
 * Несколько воркеров шлюза делят один файл: каждый метод перед работой перечитывает
 * файл с диска (если он менялся), а save() мержит наши изменения в свежий файл,
 * чтобы не затирать чужие записи. Файл заменяется атомарно (tmp + rename).
 */
export class Store {
	private constructor(
		private readonly file: string,
		private data: State,
	) {
		try {
			// Файл может ещё не существовать — на новый деплой придёт watcher по каталогу.
			const watcher = watch(dirname(file), () => this.refresh());
			// Не держим процесс ради watching: при живом сервере он и так не завершится.
			if ('unref' in watcher) {
				watcher.unref();
			}
			this.watcher = watcher;
		} catch {
			this.watcher = null; // каталога нет — Load() вернёт пустое состояние
		}
	}

	private watcher: FSWatcher | null = null;
	private seen = { mtimeMs: -1, size: -1 };

	static load(file: string): Store {
		let data: State;
		if (!existsSync(file)) {
			data = { version: 1, students: [], apps: {} };
		} else {
			let parsed: State;
			try {
				parsed = JSON.parse(readFileSync(file, 'utf8'));
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				throw new StateError(`${file}: не читается как JSON (${reason})`);
			}
			if (!isState(parsed)) {
				throw new StateError(`${file}: неизвестный формат состояния`);
			}
			data = parsed;
		}
		const store = new Store(file, data);
		store.seenFromDisk();
		return store;
	}

	/** Перечитывает файл, если он менялся на диске (правки из другого воркера). */
	private refresh(): void {
		try {
			const stats = statSync(this.file);
			if (stats.mtimeMs === this.seen.mtimeMs && stats.size === this.seen.size) {
				return;
			}
			this.data = JSON.parse(readFileSync(this.file, 'utf8')) as State;
			this.seenFromDisk();
		} catch {
			// файл пропал/не читается — оставляем текущее состояние
		}
	}

	private seenFromDisk(): void {
		try {
			const stats = statSync(this.file);
			this.seen = { mtimeMs: stats.mtimeMs, size: stats.size };
		} catch {
			this.seen = { mtimeMs: -1, size: -1 };
		}
	}

	private writeFile(state: State): void {
		mkdirSync(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.tmp`;
		writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
		renameSync(tmp, this.file);
		this.data = state;
		this.seenFromDisk();
	}

	/**
	 * Сохраняет состояние с мержем: свежий файл с диска читается, и в него
	 * добавляются/обновляются только наши студенты и приложения — чужие записи
	 * из других воркеров не затираются.
	 */
	save(): void {
		this.refresh();
		const fresh = this.readDisk() ?? this.data;
		const students = [...fresh.students];
		for (const student of this.data.students) {
			const index = students.findIndex((entry) => entry.login === student.login);
			if (index === -1) {
				students.push(student);
			} else {
				students[index] = student;
			}
		}
		const apps = { ...fresh.apps };
		for (const [key, app] of Object.entries(this.data.apps)) {
			apps[key] = app;
		}
		this.writeFile({ version: 1, students, apps });
	}

	private readDisk(): State | null {
		if (!existsSync(this.file)) {
			return null;
		}
		try {
			return JSON.parse(readFileSync(this.file, 'utf8')) as State;
		} catch {
			return null;
		}
	}

	get students(): readonly Student[] {
		this.refresh();
		return this.data.students;
	}

	get apps(): readonly AppRecord[] {
		this.refresh();
		return Object.values(this.data.apps);
	}

	student(login: string): Student | null {
		this.refresh();
		return this.data.students.find((entry) => entry.login === login) ?? null;
	}

	/** По хешу ключа. Обходятся все записи, раннего выхода нет: время не зависит от совпадения. */
	studentByKey(keyHash: string): Student | null {
		this.refresh();
		const given = Buffer.from(keyHash, 'utf8');
		let match: Student | null = null;
		for (const student of this.data.students) {
			const stored = Buffer.from(student.keyHash, 'utf8');
			if (stored.length === given.length && timingSafeEqual(given, stored)) {
				match = student;
			}
		}
		return match;
	}

	addStudent(student: Student): void {
		this.refresh();
		this.data.students.push(student);
		this.writeFile(this.data);
	}

	/** Отметка revokedAt; false, если логин неизвестен. Приложения не трогает. */
	revokeStudent(login: string, revokedAt: string): boolean {
		this.refresh();
		const student = this.data.students.find((entry) => entry.login === login);
		if (student === undefined) {
			return false;
		}
		student.revokedAt = revokedAt;
		this.writeFile(this.data);
		return true;
	}

	/** Новый ключ студента; false, если логин неизвестен. Снимает revokedAt. */
	rotateStudentKey(login: string, keyHash: string): boolean {
		this.refresh();
		const student = this.data.students.find((entry) => entry.login === login);
		if (student === undefined) {
			return false;
		}
		student.keyHash = keyHash;
		delete student.revokedAt;
		this.writeFile(this.data);
		return true;
	}

	/**
	 * Переводит приложение на другого студента (например, после выдачи личного ключа
	 * приложению, ранее задеплоенному общим ключом practice). false - нет приложения
	 * или целевой ключ уже занят.
	 */
	transferApp(login: string, repo: string, slug: string, toLogin: string): boolean {
		this.refresh();
		const fromKey = `${login}/${repo.toLowerCase()}/${slug}`;
		const toKey = `${toLogin}/${repo.toLowerCase()}/${slug}`;
		const record = this.data.apps[fromKey];
		if (record === undefined || (toKey !== fromKey && this.data.apps[toKey] !== undefined)) {
			return false;
		}
		if (toKey !== fromKey) {
			delete this.data.apps[fromKey];
			record.key = toKey;
			record.login = toLogin;
			this.data.apps[toKey] = record;
			this.writeFile(this.data);
		}
		return true;
	}

	app(key: string): AppRecord | null {
		this.refresh();
		return this.data.apps[key] ?? null;
	}

	/** Возвращает запись приложения, создавая её при первом деплое. */
	ensureApp(key: string, init: { login: string; repo: string; slug: string }): AppRecord {
		this.refresh();
		let record = this.data.apps[key];
		if (record === undefined) {
			record = { key, ...init, domainLabel: init.slug };
			this.data.apps[key] = record;
			this.writeFile(this.data);
		}
		return record;
	}

	/** Мержит изменения записи приложения и сохраняет состояние. */
	updateApp(key: string, patch: Partial<AppRecord>): AppRecord | null {
		this.refresh();
		const record = this.data.apps[key];
		if (record === undefined) {
			return null;
		}
		Object.assign(record, patch);
		this.writeFile(this.data);
		return record;
	}

	/** Закрывает watcher состояния (для полноты API; серверу не требуется). */
	close(): void {
		this.watcher?.close();
		this.watcher = null;
	}

	/** Приложение (любого студента), уже занимающее метку домена. */
	domainOwner(label: string): AppRecord | null {
		this.refresh();
		return this.apps.find((entry) => entry.domainLabel === label) ?? null;
	}
}

function isState(value: State): boolean {
	return (
		typeof value === 'object' &&
		value !== null &&
		value.version === 1 &&
		Array.isArray(value.students) &&
		typeof value.apps === 'object' &&
		value.apps !== null
	);
}
