import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PRMergeMethod } from "./api";

const store = new Map<string, string>();
let readGate: Promise<void> | undefined;
vi.mock("@react-native-async-storage/async-storage", () => ({
	default: {
		getItem: async (key: string) => { await readGate; return store.get(key) ?? null; },
		setItem: async (key: string, value: string) => { store.set(key, value); },
		removeItem: async (key: string) => { store.delete(key); },
	},
}));

const { useMergeMethod } = await import("./prMergeMethod");

let renderer: ReactTestRenderer | undefined;
let current: [PRMergeMethod, (method: PRMergeMethod) => void] | undefined;
function Harness({ repo }: { repo: string }) {
	current = useMergeMethod(repo);
	return null;
}
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); store.clear(); readGate = undefined; });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.unstubAllGlobals(); });

it("loads the repo's remembered method", async () => {
	store.set("ao.prMergeMethod", JSON.stringify({ "o/r": "rebase" }));
	await act(async () => { renderer = create(<Harness repo="o/r" />); });
	expect(current![0]).toBe("rebase");
});

it("a choice made while the remembered method loads is not undone by the load", async () => {
	store.set("ao.prMergeMethod", JSON.stringify({ "o/r": "squash" }));
	let release!: () => void;
	readGate = new Promise((resolve) => { release = resolve; });
	await act(async () => { renderer = create(<Harness repo="o/r" />); });
	act(() => current![1]("rebase"));
	await act(async () => { release(); await readGate; await new Promise((resolve) => setTimeout(resolve, 0)); });
	expect(current![0]).toBe("rebase");
	expect(JSON.parse(store.get("ao.prMergeMethod")!)).toEqual({ "o/r": "rebase" });
});

it("another repo loads its own method after a choice in the first", async () => {
	store.set("ao.prMergeMethod", JSON.stringify({ "o/b": "merge" }));
	await act(async () => { renderer = create(<Harness repo="o/a" />); });
	act(() => current![1]("rebase"));
	await act(async () => { renderer!.update(<Harness repo="o/b" />); });
	expect(current![0]).toBe("merge");
});
