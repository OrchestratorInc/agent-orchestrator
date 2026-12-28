import { beforeEach, describe, expect, it, vi } from "vitest";
import { recentStorageKey, type RecentSharedArtifact } from "../lib/recently-opened-artifacts";
import { useRecentlyOpenedStore } from "./recently-opened-store";

const ONE = recentStorageKey("https://cp.test", "user-1")!;
const TWO = recentStorageKey("https://cp.test", "user-2")!;

function entry(linkId: string, openedAt: string): RecentSharedArtifact {
	return { linkId, name: `${linkId}.md`, contentType: "text/markdown", access: "restricted", updatedAt: "2030-01-01T00:00:00Z", openedAt };
}

describe("recently opened store", () => {
	beforeEach(() => {
		window.localStorage.clear();
		useRecentlyOpenedStore.setState({ key: null, entries: [] });
	});

	it("saves an opened link for its account and shows it", () => {
		const store = useRecentlyOpenedStore.getState();
		store.load(ONE);
		expect(store.record(ONE, entry("a", "2030-01-01T00:00:00Z"))).toEqual({ added: true, evicted: false });
		expect(useRecentlyOpenedStore.getState().entries.map((item) => item.linkId)).toEqual(["a"]);
		expect(JSON.parse(window.localStorage.getItem(ONE)!)).toMatchObject({ version: 1, entries: [{ linkId: "a" }] });
	});

	it("saves nothing without an account", () => {
		expect(useRecentlyOpenedStore.getState().record(null, entry("a", "2030-01-01T00:00:00Z"))).toBeNull();
		expect(window.localStorage.length).toBe(0);
	});

	it("keeps a link opened for another account in that account's list only", () => {
		const store = useRecentlyOpenedStore.getState();
		store.load(TWO);
		// Opened while signed in as one, read after switching to two.
		store.record(ONE, entry("a", "2030-01-01T00:00:00Z"));
		expect(useRecentlyOpenedStore.getState().entries).toEqual([]);
		store.load(ONE);
		expect(useRecentlyOpenedStore.getState().entries.map((item) => item.linkId)).toEqual(["a"]);
		store.load(null);
		expect(useRecentlyOpenedStore.getState().entries).toEqual([]);
	});

	it("removes one link and clears the rest", () => {
		const store = useRecentlyOpenedStore.getState();
		store.load(ONE);
		store.record(ONE, entry("a", "2030-01-01T00:00:00Z"));
		store.record(ONE, entry("b", "2030-01-02T00:00:00Z"));
		store.remove("a");
		expect(useRecentlyOpenedStore.getState().entries.map((item) => item.linkId)).toEqual(["b"]);
		expect(store.clear(new Set(["b"]))).toBe(1);
		expect(useRecentlyOpenedStore.getState().entries).toEqual([]);
		expect(window.localStorage.getItem(ONE)).toBeNull();
	});

	it("keeps another window's opens when saving, and follows its changes", () => {
		const store = useRecentlyOpenedStore.getState();
		store.load(ONE);
		// Another window saved a link this one has not read yet.
		window.localStorage.setItem(ONE, JSON.stringify({ version: 1, entries: [entry("other", "2030-01-01T00:00:00Z")] }));
		store.record(ONE, entry("mine", "2030-01-02T00:00:00Z"));
		expect(useRecentlyOpenedStore.getState().entries.map((item) => item.linkId)).toEqual(["mine", "other"]);

		window.localStorage.setItem(ONE, JSON.stringify({ version: 1, entries: [entry("later", "2030-01-03T00:00:00Z")] }));
		window.dispatchEvent(new StorageEvent("storage", { key: ONE }));
		expect(useRecentlyOpenedStore.getState().entries.map((item) => item.linkId)).toEqual(["later"]);
		// Another account's list changing leaves this one alone.
		window.dispatchEvent(new StorageEvent("storage", { key: TWO }));
		expect(useRecentlyOpenedStore.getState().entries.map((item) => item.linkId)).toEqual(["later"]);
	});

	it("clears only the links shown, keeping hidden ones", () => {
		const store = useRecentlyOpenedStore.getState();
		store.load(ONE);
		store.record(ONE, entry("shown", "2030-01-01T00:00:00Z"));
		store.record(ONE, entry("hidden", "2030-01-02T00:00:00Z"));
		expect(store.clear(new Set(["shown"]))).toBe(1);
		expect(useRecentlyOpenedStore.getState().entries.map((item) => item.linkId)).toEqual(["hidden"]);
	});

	it("reports nothing saved or removed, and keeps the list, when storage fails", () => {
		const store = useRecentlyOpenedStore.getState();
		store.load(ONE);
		store.record(ONE, entry("a", "2030-01-01T00:00:00Z"));
		const setItem = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => { throw new Error("full"); });
		const removeItem = vi.spyOn(window.localStorage, "removeItem").mockImplementation(() => { throw new Error("unavailable"); });
		try {
			expect(store.record(ONE, entry("b", "2030-01-02T00:00:00Z"))).toBeNull();
			expect(store.remove("a")).toBe(false);
			expect(store.clear(new Set(["a"]))).toBe(0);
			expect(useRecentlyOpenedStore.getState().entries.map((item) => item.linkId)).toEqual(["a"]);
		} finally {
			setItem.mockRestore();
			removeItem.mockRestore();
		}
		expect(store.remove("a")).toBe(true);
		expect(useRecentlyOpenedStore.getState().entries).toEqual([]);
	});
});
