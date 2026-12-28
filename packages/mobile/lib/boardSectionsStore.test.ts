import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({
	items: new Map<string, string>(),
	gate: undefined as Promise<void> | undefined,
	failReads: false,
	writes: [] as string[],
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => {
		await storage.gate;
		if (storage.failReads) throw new Error("storage unavailable");
		return storage.items.get(key) ?? null;
	},
	setItem: async (key: string, value: string) => { storage.writes.push(value); storage.items.set(key, value); },
} }));

// The module keeps the folds for the life of the app, so each case loads a fresh copy.
async function freshStore() {
	vi.resetModules();
	return import("./boardSectionsStore");
}

beforeEach(() => {
	storage.items.clear();
	storage.writes = [];
	storage.gate = undefined;
	storage.failReads = false;
});

describe("boardSectionsStore", () => {
	it("starts with nothing folded", async () => {
		const store = await freshStore();
		await store.loadBoardSections();
		expect(store.foldedSections()).toEqual({});
	});

	it("reads the folds saved by an earlier launch", async () => {
		storage.items.set("ao.boardSections", JSON.stringify(["pinned"]));
		const store = await freshStore();
		await store.loadBoardSections();
		expect(store.foldedSections()).toEqual({ pinned: true });
	});

	it("reads a corrupt or foreign value as nothing folded, and never throws", async () => {
		for (const raw of ["{not json", JSON.stringify({ pinned: true }), JSON.stringify([1, null]), "\"pinned\""]) {
			storage.items.set("ao.boardSections", raw);
			const store = await freshStore();
			await expect(store.loadBoardSections()).resolves.toBeUndefined();
			expect(store.foldedSections()).toEqual({});
		}
	});

	it("reads a storage failure as nothing folded, and never throws", async () => {
		storage.failReads = true;
		const store = await freshStore();
		await expect(store.loadBoardSections()).resolves.toBeUndefined();
		expect(store.foldedSections()).toEqual({});
	});

	it("saves a fold and an unfold, and tells every listener", async () => {
		const store = await freshStore();
		await store.loadBoardSections();
		const listener = vi.fn();
		const unsubscribe = store.subscribeBoardSections(listener);
		store.setSectionFolded("pinned", true);
		expect(store.foldedSections()).toEqual({ pinned: true });
		store.setSectionFolded("pinned", false);
		expect(store.foldedSections()).toEqual({});
		expect(listener).toHaveBeenCalledTimes(2);
		await Promise.resolve();
		expect(storage.writes).toEqual([JSON.stringify(["pinned"]), JSON.stringify([])]);
		unsubscribe();
		store.setSectionFolded("pinned", true);
		expect(listener).toHaveBeenCalledTimes(2);
	});

	// useSyncExternalStore re-renders on a new snapshot, so an unchanged fold keeps the same one.
	it("keeps the same snapshot, and writes nothing, when a fold does not change", async () => {
		const store = await freshStore();
		await store.loadBoardSections();
		const before = store.foldedSections();
		store.setSectionFolded("pinned", false);
		expect(store.foldedSections()).toBe(before);
		await Promise.resolve();
		expect(storage.writes).toEqual([]);
	});

	it("keeps a fold made before the saved one was read", async () => {
		storage.items.set("ao.boardSections", JSON.stringify([]));
		let release = () => {};
		storage.gate = new Promise((resolve) => { release = resolve; });
		const store = await freshStore();
		const loading = store.loadBoardSections();
		store.setSectionFolded("pinned", true);
		release();
		await loading;
		expect(store.foldedSections()).toEqual({ pinned: true });
	});
});
