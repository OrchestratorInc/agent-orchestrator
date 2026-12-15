import { beforeEach, describe, expect, it } from "vitest";
import { cachedFirstAppVersion, FIRST_APP_VERSION_KEY, primeFirstAppVersion, resetFirstAppVersionForTest } from "./firstAppVersion";

function memoryStorage(initial: Record<string, string> = {}) {
	const data = new Map(Object.entries(initial));
	return {
		data,
		getItem: async (key: string) => data.get(key) ?? null,
		setItem: async (key: string, value: string) => void data.set(key, value),
	};
}

describe("first_app_version", () => {
	beforeEach(() => resetFirstAppVersionForTest());

	it("records the running version on the launch that created the install ID, and keeps it after an update", async () => {
		const storage = memoryStorage();
		await primeFirstAppVersion("1.4.0", () => true, storage);
		expect(cachedFirstAppVersion()).toBe("1.4.0");
		resetFirstAppVersionForTest();
		await primeFirstAppVersion("1.5.0", () => false, storage);
		expect(cachedFirstAppVersion()).toBe("1.4.0");
		expect(storage.data.get(FIRST_APP_VERSION_KEY)).toBe("1.4.0");
	});

	it("does not guess for an install that existed before this release", async () => {
		const storage = memoryStorage();
		await primeFirstAppVersion("1.5.0", () => false, storage);
		expect(cachedFirstAppVersion()).toBeNull();
		expect(storage.data.has(FIRST_APP_VERSION_KEY)).toBe(false);
	});

	it("keeps only a version-number shape", async () => {
		await primeFirstAppVersion("unknown", () => true, memoryStorage());
		expect(cachedFirstAppVersion()).toBeNull();
		await primeFirstAppVersion("1.5.0", () => false, memoryStorage({ [FIRST_APP_VERSION_KEY]: "/Users/me" }));
		expect(cachedFirstAppVersion()).toBeNull();
	});
});
