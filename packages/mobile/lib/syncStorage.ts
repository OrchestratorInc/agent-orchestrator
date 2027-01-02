type SyncKV = {
	getItemSync(key: string): string | null;
	setItemSync(key: string, value: string): void;
	removeItemSync(key: string): void;
};

let resolved = false;
let store: SyncKV | null = null;
const poisonedKeys = new Set<string>();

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
	if (poisonedKeys.has(key)) return undefined;
	const kv = syncStore();
	if (!kv) return undefined;
	try {
		return kv.getItemSync(key);
	} catch {
		return undefined;
	}
}

/** Writes a key synchronously when available; invalidates any stale entry on failure. */
export function setSyncItem(key: string, value: string): boolean {
	const kv = syncStore();
	if (!kv) return false;
	try {
		kv.setItemSync(key, value);
		poisonedKeys.delete(key);
		return true;
	} catch {
		try {
			kv.removeItemSync(key);
		} catch {
			poisonedKeys.add(key);
		}
		return false;
	}
}

/** Removes a key synchronously when available; throws on an actual native deletion failure. */
export function removeSyncItem(key: string): boolean {
	const kv = syncStore();
	if (!kv) return false;
	kv.removeItemSync(key);
	poisonedKeys.delete(key);
	return true;
}

/** Whether native synchronous KV storage is active in this runtime. */
export function hasSyncStorage(): boolean {
	return syncStore() !== null;
}
