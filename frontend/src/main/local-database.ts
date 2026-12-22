import { existsSync } from "node:fs";
import * as sqlite from "node:sqlite";

export default class Database {
	readonly #db: sqlite.DatabaseSync;
	constructor(file: string, options: { readonly?: boolean; fileMustExist?: boolean; timeout?: number } = {}) {
		if (options.fileMustExist && !existsSync(file)) throw new Error("Missing local database.");
		this.#db = new sqlite.DatabaseSync(file, { readOnly: options.readonly === true });
		if (options.timeout && Number.isSafeInteger(options.timeout)) this.#db.exec("PRAGMA busy_timeout = " + options.timeout);
	}
	prepare(source: string) {
		const statement = this.#db.prepare(source);
		if (/^\s*SELECT\b/i.test(source)) statement.setReadBigInts(true);
		return statement;
	}
	exec(source: string) { this.#db.exec(source); return this; }
	pragma(source: string, options?: { simple?: boolean }): unknown {
		const row = this.prepare("PRAGMA " + source).get();
		return options?.simple && row ? Object.values(row)[0] : row;
	}
	async backup(filename: string): Promise<unknown> {
		if (sqlite.backup) return sqlite.backup(this.#db, filename);
		const queryOnly = this.pragma("query_only", { simple: true });
		try {
			if (queryOnly) this.pragma("query_only = OFF");
			return this.prepare("VACUUM INTO ?").run(filename);
		} finally { if (queryOnly) this.pragma("query_only = ON"); }
	}
	close() { this.#db.close(); }
}
