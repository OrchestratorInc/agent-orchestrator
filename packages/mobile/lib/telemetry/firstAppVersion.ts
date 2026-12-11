// first_app_version: the app version this install first ran, on every mobile
// event, mirroring the desktop and daemon (#9647). It is recorded only on the
// launch that created the phone's install ID. An install that existed before
// this release already has an ID, so its current version may be an update and
// it gets no value rather than a guess.

export const FIRST_APP_VERSION_KEY = "ao.firstAppVersion";

// Version-number shape only (1.4.0, 1.5.0-preview.3), so nothing else can ride it.
const VERSION = /^\d+\.\d+\.\d+(?:[.+-][A-Za-z0-9.+-]+)?$/;

export function validFirstAppVersion(value: unknown): value is string {
	return typeof value === "string" && value.length <= 64 && VERSION.test(value);
}

type Storage = {
	getItem(key: string): Promise<string | null>;
	setItem(key: string, value: string): Promise<void>;
};

let cached: string | null = null;

/** Reads the stored first version, recording the running one on a fresh install. Never throws. */
export async function primeFirstAppVersion(version: string, freshInstall: () => boolean, storage: Storage): Promise<void> {
	try {
		const stored = await storage.getItem(FIRST_APP_VERSION_KEY);
		if (stored !== null) {
			cached = validFirstAppVersion(stored) ? stored : null;
			return;
		}
		if (!freshInstall() || !validFirstAppVersion(version)) return;
		await storage.setItem(FIRST_APP_VERSION_KEY, version);
		cached = version;
	} catch {
		// Unreadable or unwritable: the property is omitted.
	}
}

export function cachedFirstAppVersion(): string | null {
	return cached;
}

/** Test seam. */
export function resetFirstAppVersionForTest(): void {
	cached = null;
}
