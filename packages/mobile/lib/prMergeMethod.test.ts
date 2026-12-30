import { beforeEach, describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
// A read held until the test lets it go, to overlap a save with a forget.
let readGate: Promise<void> | undefined;
vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: async (key: string) => { await readGate; return store.get(key) ?? null; },
		setItem: async (key: string, value: string) => { store.set(key, value); },
		removeItem: async (key: string) => { store.delete(key); },
	},
}));

const { forgetMergeMethods, loadMergeMethod, saveMergeMethod } = await import("./prMergeMethod");

describe("merge method per repo", () => {
	beforeEach(() => { store.clear(); readGate = undefined; });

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

	it("a save started before the methods are forgotten does not write them back", async () => {
		store.set("ao.prMergeMethod", JSON.stringify({ "acme/private": "rebase" }));
		let release!: () => void;
		readGate = new Promise((resolve) => { release = resolve; });
		const saving = saveMergeMethod("o/r", "merge");
		const forgetting = forgetMergeMethods();
		release();
		await Promise.all([saving, forgetting]);
		expect(store.has("ao.prMergeMethod")).toBe(false);
	});

	it("a choice made after the methods are forgotten is kept", async () => {
		store.set("ao.prMergeMethod", JSON.stringify({ "acme/private": "rebase" }));
		await forgetMergeMethods();
		await saveMergeMethod("o/r", "merge");
		expect(JSON.parse(store.get("ao.prMergeMethod")!)).toEqual({ "o/r": "merge" });
	});

	it("two saves at once keep both repos", async () => {
		await Promise.all([saveMergeMethod("o/a", "merge"), saveMergeMethod("o/b", "rebase")]);
		expect(await loadMergeMethod("o/a")).toBe("merge");
		expect(await loadMergeMethod("o/b")).toBe("rebase");
	});
});
