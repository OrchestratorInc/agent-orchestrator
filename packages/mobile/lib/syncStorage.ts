type SyncKV = {
	getItemSync(key: string): string | null;
	setItemSync(key: string, value: string): void;
	removeItemSync(key: string): void;
};

let resolved = false;
let store: SyncKV | null = null;

function hasNativeSQLite(): boolean {
	const g = globalThis as { expo?: { modules?: Record<string, unknown> } };
	return Boolean(g.expo?.modules?.ExpoSQLite);
}

function syncStore(): SyncKV | null {
	if (resolved) return store;
	resolved = true;
	if (!hasNativeSQLite()) return null;
	try {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const mod = require("expo-sqlite/kv-store") as { default?: SyncKV; Storage?: SyncKV };
		const candidate = mod.Storage ?? mod.default ?? null;
		if (candidate && typeof candidate.getItemSync === "function") {
			store = candidate;
		}
	} catch {
		store = null;
	}
	return store;
}

/**
 * Reads a key synchronously via native SQLite JSI.
 * Returns `undefined` when synchronous storage is unavailable (tests or older
 * native binaries), or `string | null` when available.
 */
export function getSyncItem(key: string): string | null | undefined {
	const kv = syncStore();
	if (!kv) return undefined;
	try {
		return kv.getItemSync(key);
	} catch {
		return undefined;
	}
}

/** Writes a key synchronously when available; returns true on success. */
export function setSyncItem(key: string, value: string): boolean {
	const kv = syncStore();
	if (!kv) return false;
	try {
		kv.setItemSync(key, value);
		return true;
	} catch {
		return false;
	}
}

/** Removes a key synchronously when available; returns true on success. */
export function removeSyncItem(key: string): boolean {
	const kv = syncStore();
	if (!kv) return false;
	try {
		kv.removeItemSync(key);
		return true;
	} catch {
		return false;
	}
}

/** Whether native synchronous KV storage is active in this runtime. */
export function hasSyncStorage(): boolean {
	return syncStore() !== null;
}
