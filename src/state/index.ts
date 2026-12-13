import { timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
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

/** Состояние шлюза: студенты и приложения. Единственный источник истины, файл — /data/state.json. */
export class Store {
	private constructor(
		private readonly file: string,
		private readonly data: State,
	) {}

	/** Нет файла — пустое состояние; битый JSON — ошибка (молча не сбрасываем). */
	static load(file: string): Store {
		if (!existsSync(file)) {
			return new Store(file, { version: 1, students: [], apps: {} });
		}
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
		return new Store(file, parsed);
	}

	/**
	 * Атомарная запись через <file>.tmp + rename. Синхронно, потому что состояние меняется
	 * в середине обработки запроса; у Bun нет синхронного файлового API.
	 */
	save(): void {
		mkdirSync(dirname(this.file), { recursive: true });
		const tmp = `${this.file}.tmp`;
		writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
		renameSync(tmp, this.file);
	}

	get students(): readonly Student[] {
		return this.data.students;
	}

	get apps(): readonly AppRecord[] {
		return Object.values(this.data.apps);
	}

	student(login: string): Student | null {
		return this.data.students.find((entry) => entry.login === login) ?? null;
	}

	/** По хешу ключа. Обходятся все записи, раннего выхода нет: время не зависит от совпадения. */
	studentByKey(keyHash: string): Student | null {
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
		this.data.students.push(student);
		this.save();
	}

	/** Отметка revokedAt; false, если логин неизвестен. Приложения не трогает. */
	revokeStudent(login: string, revokedAt: string): boolean {
		const student = this.data.students.find((entry) => entry.login === login);
		if (student === undefined) {
			return false;
		}
		student.revokedAt = revokedAt;
		this.save();
		return true;
	}

	app(key: string): AppRecord | null {
		return this.data.apps[key] ?? null;
	}

	/** Возвращает запись приложения, создавая её при первом деплое. */
	ensureApp(key: string, init: { login: string; repo: string; slug: string }): AppRecord {
		let record = this.data.apps[key];
		if (record === undefined) {
			record = { key, ...init, domainLabel: init.slug };
			this.data.apps[key] = record;
			this.save();
		}
		return record;
	}

	/** Приложение (любого студента), уже занимающее метку домена. */
	domainOwner(label: string): AppRecord | null {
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