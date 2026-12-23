declare module "better-sqlite3" {
	type DatabaseOptions = {
		readonly?: boolean;
		fileMustExist?: boolean;
		timeout?: number;
	};

	type Statement = {
		all: (...parameters: unknown[]) => unknown[];
		get: (...parameters: unknown[]) => unknown;
		run: (...parameters: unknown[]) => unknown;
	};

	class Database {
		constructor(filename: string, options?: DatabaseOptions);
		pragma(source: string, options?: { simple?: boolean }): unknown;
		backup(filename: string): Promise<unknown>;
		exec(source: string): this;
		prepare(source: string): Statement;
		transaction<T>(callback: () => T): () => T;
		function(name: string, callback: (value: unknown) => number): this;
		close(): void;
	}

	export default Database;
}
