import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const storage = vi.hoisted(() => ({
	async: new Map<string, string>(),
	sync: undefined as string | null | undefined,
	gate: undefined as Promise<void> | undefined,
	asyncReads: 0,
	asyncWrites: [] as string[],
}));
vi.mock("@react-native-async-storage/async-storage", () => ({ default: {
	getItem: async (key: string) => {
		storage.asyncReads += 1;
		await storage.gate;
		return storage.async.get(key) ?? null;
	},
	setItem: async (key: string, value: string) => { storage.asyncWrites.push(value); storage.async.set(key, value); },
} }));
vi.mock("./syncStorage", () => ({ getSyncItem: () => storage.sync, setSyncItem: () => true }));

async function shownLayout(): Promise<{ store: typeof import("./boardLayoutStore"); layout: () => string; renderer: ReactTestRenderer }> {
	vi.resetModules();
	const store = await import("./boardLayoutStore");
	let current = "";
	function Probe() {
		current = store.useBoardLayout();
		return null;
	}
	let renderer!: ReactTestRenderer;
	await act(async () => { renderer = create(<Probe />); });
	return { store, layout: () => current, renderer };
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	storage.async.clear();
	storage.sync = undefined;
	storage.gate = undefined;
	storage.asyncReads = 0;
	storage.asyncWrites = [];
});

describe("boardLayoutStore", () => {
	it("reads a saved layout from async storage when synchronous storage has none", async () => {
		storage.async.set("ao.boardLayout", "lanes");
		const { layout, renderer } = await shownLayout();
		expect(layout()).toBe("lanes");
		act(() => renderer.unmount());
	});

	it("keeps a layout read synchronously over a stale async one", async () => {
		storage.sync = "lanes";
		storage.async.set("ao.boardLayout", "list");
		const { layout, renderer } = await shownLayout();
		expect(layout()).toBe("lanes");
		expect(storage.asyncReads).toBe(0);
		act(() => renderer.unmount());
	});

	it("keeps and saves an explicit List chosen before the saved Lanes was read", async () => {
		storage.async.set("ao.boardLayout", "lanes");
		let release = () => {};
		storage.gate = new Promise((resolve) => { release = resolve; });
		const { store, layout, renderer } = await shownLayout();
		await act(async () => { store.setBoardLayout("list"); });
		release();
		await act(async () => { await Promise.resolve(); });
		expect(layout()).toBe("list");
		expect(storage.asyncWrites).toEqual(["list"]);
		act(() => renderer.unmount());
	});
});
