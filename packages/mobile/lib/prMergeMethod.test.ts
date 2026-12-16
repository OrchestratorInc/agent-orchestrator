import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: async (key: string) => store.get(key) ?? null,
		setItem: async (key: string, value: string) => { store.set(key, value); },
		removeItem: async (key: string) => { store.delete(key); },
	},
}));

const { loadMergeMethod, saveMergeMethod } = await import("./prMergeMethod");

describe("merge method per repo", () => {
	beforeEach(() => store.clear());

	it("remembers the method per repo", async () => {
		await saveMergeMethod("o/r", "rebase");
		expect(await loadMergeMethod("o/r")).toBe("rebase");
		expect(await loadMergeMethod("o/x")).toBe("squash");
	});

	it("falls back to squash on a corrupt store", async () => {
		store.set("ao.prMergeMethod", "{not json");
		expect(await loadMergeMethod("o/r")).toBe("squash");
		store.set("ao.prMergeMethod", JSON.stringify({ "o/r": "fast-forward" }));
		expect(await loadMergeMethod("o/r")).toBe("squash");
	});

	it("keeps other repos when saving one", async () => {
		await saveMergeMethod("o/a", "merge");
		await saveMergeMethod("o/b", "rebase");
		expect(await loadMergeMethod("o/a")).toBe("merge");
	});
});
