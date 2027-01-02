import { existsSync } from "node:fs";
import { backup, DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";

export type SqliteOpenOptions = {
	readonly?: boolean;
	fileMustExist?: boolean;
	timeout?: number;
};

export type SqliteStatement = {
	all: (...parameters: unknown[]) => Record<string, unknown>[];
	get: (...parameters: unknown[]) => Record<string, unknown> | undefined;
	run: (...parameters: unknown[]) => unknown;
};

const MIN_SAFE_BIGINT = BigInt(Number.MIN_SAFE_INTEGER);
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

function normalizeValue(value: unknown): unknown {
	if (typeof value === "bigint") {
		return value >= MIN_SAFE_BIGINT && value <= MAX_SAFE_BIGINT ? Number(value) : value;
	}
	if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
		return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
	}
	return value;
}

function normalizeRow(row: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
	if (!row) return undefined;
	const normalized: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(row)) {
		normalized[key] = normalizeValue(value);
	}
	return normalized;
}

function bindParameters(parameters: unknown[]): SQLInputValue[] {
	return parameters.map((value) => (value === undefined ? null : (value as SQLInputValue)));
}

export class SqliteDatabase {
	private readonly db: DatabaseSync;

	constructor(filename: string, options: SqliteOpenOptions = {}) {
		if (options.fileMustExist && !options.readonly && !existsSync(filename)) {
			throw new Error(`SQLite database file does not exist: ${filename}`);
		}
		this.db = new DatabaseSync(filename, {
			readOnly: options.readonly ?? false,
			timeout: options.timeout ?? 0,
		});
	}

	pragma(source: string, options?: { simple?: boolean }): unknown {
		const statement = this.prepareStatement(`PRAGMA ${source}`);
		const rows = statement.all() as Record<string, unknown>[];
		if (!options?.simple) return rows.map((row) => normalizeRow(row)!);
		const first = rows[0];
		if (!first) return undefined;
		const values = Object.values(first);
		return values.length > 0 ? normalizeValue(values[0]) : undefined;
	}

	backup(destination: string): Promise<number> {
		return backup(this.db, destination);
	}

	exec(source: string): this {
		this.db.exec(source);
		return this;
	}

	prepare(source: string): SqliteStatement {
		const statement = this.prepareStatement(source);
		return {
			all: (...parameters: unknown[]) =>
				(statement.all(...bindParameters(parameters)) as Record<string, unknown>[]).map((row) => normalizeRow(row)!),
			get: (...parameters: unknown[]) =>
				normalizeRow(statement.get(...bindParameters(parameters)) as Record<string, unknown> | undefined),
			run: (...parameters: unknown[]) => statement.run(...bindParameters(parameters)),
		};
	}

	close(): void {
		this.db.close();
	}

	private prepareStatement(source: string): StatementSync {
		const statement = this.db.prepare(source);
		statement.setReadBigInts(true);
		return statement;
	}
}
