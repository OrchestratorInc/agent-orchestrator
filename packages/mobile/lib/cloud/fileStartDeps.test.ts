import { beforeEach, describe, expect, it, vi } from "vitest";

const appState = vi.hoisted(() => ({ current: "active", listeners: new Set<(state: string) => void>() }));
vi.mock("react-native", () => ({
	AppState: {
		get currentState() { return appState.current; },
		addEventListener: (_: string, listener: (state: string) => void) => {
			appState.listeners.add(listener);
			return { remove: () => appState.listeners.delete(listener) };
		},
	},
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(async () => null), setItem: vi.fn(async () => {}) } }));

import { SPAWN_DRAFT_KEEP_MS } from "../spawnDraftKeep";
import { storedFileStartAttempts, whenAppActive } from "./fileStartDeps";

const DAY = 24 * 60 * 60 * 1000;

function memoryStorage() {
	const items = new Map<string, string>();
	return {
		items,
		getItem: vi.fn(async (key: string) => items.get(key) ?? null),
		setItem: vi.fn(async (key: string, value: string) => { items.set(key, value); }),
	};
}

describe("Cloud starts with files kept on the phone", () => {
	it("keeps an attempt for a retry after the app was closed, until it settles", async () => {
		const storage = memoryStorage();
		const first = storedFileStartAttempts(storage, () => 1_000);
		await first.set("req-1", { key: "req-1:files:a", sessionId: "s1", attachmentIds: ["att-1"] });
		// Another run of the app reads the same storage.
		const later = storedFileStartAttempts(storage, () => 2_000);
		expect(await later.get("req-1")).toEqual({ key: "req-1:files:a", sessionId: "s1", attachmentIds: ["att-1"] });
		await later.delete("req-1");
		expect(await later.get("req-1")).toBeUndefined();
	});

	it("keeps an attempt as long as the draft that holds its request id, then drops it", async () => {
		const storage = memoryStorage();
		let now = 0;
		const attempts = storedFileStartAttempts(storage, () => now);
		await attempts.set("old", { key: "old:files:a" });
		now = SPAWN_DRAFT_KEEP_MS;
		expect(await attempts.get("old")).toEqual({ key: "old:files:a" });
		now = SPAWN_DRAFT_KEEP_MS + DAY;
		expect(await attempts.get("old")).toBeUndefined();
		await attempts.set("new", { key: "new:files:a" });
		expect(Object.keys(JSON.parse(storage.items.get("ao.cloud.fileStarts.v1")!))).toEqual(["new"]);
	});

	it("writes one change after another, so no step's progress is lost", async () => {
		const storage = memoryStorage();
		const attempts = storedFileStartAttempts(storage);
		await Promise.all([attempts.set("a", { key: "a:1" }), attempts.set("b", { key: "b:1" }), attempts.delete("a")]);
		expect(Object.keys(JSON.parse(storage.items.get("ao.cloud.fileStarts.v1")!))).toEqual(["b"]);
	});

	it("lives on while the draft holding its request id is saved again", async () => {
		const storage = memoryStorage();
		let now = 0;
		const attempts = storedFileStartAttempts(storage, () => now);
		await attempts.set("r", { key: "r:files:a" });
		// The draft is saved again on day 6, so it can be restored until day 13.
		now = 6 * DAY;
		await attempts.touch!("r");
		now = 12 * DAY;
		expect(await attempts.get("r")).toEqual({ key: "r:files:a" });
		// Without a refresh it would have gone after the draft's first week.
		const untouched = storedFileStartAttempts(memoryStorage(), () => now);
		now = 0;
		await untouched.set("r", { key: "r:files:a" });
		now = 12 * DAY;
		expect(await untouched.get("r")).toBeUndefined();
	});

	it("refreshes at most hourly, and never makes an attempt that isn't there", async () => {
		const storage = memoryStorage();
		let now = 0;
		const attempts = storedFileStartAttempts(storage, () => now);
		await attempts.touch!("missing");
		expect(storage.setItem).not.toHaveBeenCalled();
		await attempts.set("r", { key: "r:files:a" });
		now = 30 * 60 * 1000;
		await attempts.touch!("r");
		expect(storage.setItem).toHaveBeenCalledTimes(1);
		now = 2 * 60 * 60 * 1000;
		await attempts.touch!("r");
		expect(storage.setItem).toHaveBeenCalledTimes(2);
		expect(JSON.parse(storage.items.get("ao.cloud.fileStarts.v1")!).r.at).toBe(now);
	});

	it("fails a write when storage can't be read, instead of writing over every kept start", async () => {
		const storage = memoryStorage();
		const attempts = storedFileStartAttempts(storage);
		await attempts.set("a", { key: "a:1" });
		storage.getItem.mockRejectedValueOnce(new Error("busy"));
		await expect(attempts.set("b", { key: "b:1" })).rejects.toThrow("busy");
		expect(Object.keys(JSON.parse(storage.items.get("ao.cloud.fileStarts.v1")!))).toEqual(["a"]);
		storage.getItem.mockRejectedValueOnce(new Error("busy"));
		await expect(attempts.get("a")).rejects.toThrow("busy");
		// The queue goes on after a failed write.
		await attempts.set("b", { key: "b:1" });
		expect(Object.keys(JSON.parse(storage.items.get("ao.cloud.fileStarts.v1")!))).toEqual(["a", "b"]);
	});

	it("reads storage it can't parse as empty", async () => {
		const storage = memoryStorage();
		storage.items.set("ao.cloud.fileStarts.v1", "not json");
		expect(await storedFileStartAttempts(storage).get("a")).toBeUndefined();
	});
});

describe("waiting for the foreground", () => {
	beforeEach(() => { appState.current = "active"; appState.listeners.clear(); });

	it("goes on at once in the foreground", async () => {
		await expect(whenAppActive()).resolves.toBeUndefined();
		expect(appState.listeners.size).toBe(0);
	});

	it("waits in the background until the app is active again, or gives up waiting", async () => {
		appState.current = "background";
		let resumed = false;
		const waiting = whenAppActive().then(() => { resumed = true; });
		await Promise.resolve();
		for (const listener of appState.listeners) listener("inactive");
		await Promise.resolve();
		expect(resumed).toBe(false);
		for (const listener of [...appState.listeners]) listener("active");
		await waiting;
		expect(appState.listeners.size).toBe(0);

		vi.useFakeTimers();
		const timedOut = whenAppActive(1_000);
		await vi.advanceTimersByTimeAsync(1_000);
		await expect(timedOut).resolves.toBeUndefined();
		expect(appState.listeners.size).toBe(0);
		vi.useRealTimers();
	});
});
