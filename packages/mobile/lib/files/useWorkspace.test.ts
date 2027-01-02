import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-router", async () => {
	const { useEffect } = await import("react");
	return { useFocusEffect: (effect: () => () => void) => useEffect(effect, [effect]) };
});
vi.mock("react-native", () => ({ AppState: { currentState: "active" } }));
vi.mock("../appStatePoll", () => ({ shouldPoll: () => true }));
vi.mock("../connectionError", () => ({ userFacingError: () => "" }));

import type { WorkspaceManifest } from "./api";
import type { FilesBackend } from "./backend";
import { cachedManifest, rememberManifest, useWorkspaceManifest } from "./useWorkspace";

const manifest = (sessionId: string) => ({ sessionId }) as WorkspaceManifest;

describe("the manifest a sheet reuses", () => {
	// Megabytes each on a big worktree, so only the newest read is kept.
	it("holds one manifest, the newest, not one per session", () => {
		const mac = { key: "mac" };
		rememberManifest(mac, "s1", manifest("s1"));
		expect(cachedManifest(mac, "s1")?.sessionId).toBe("s1");
		rememberManifest(mac, "s2", manifest("s2"));
		expect(cachedManifest(mac, "s2")?.sessionId).toBe("s2");
		expect(cachedManifest(mac, "s1")).toBeNull();
		expect(cachedManifest({ key: "other" }, "s2")).toBeNull();
		expect(cachedManifest(null, "s2")).toBeNull();
	});
});

describe("a missing worktree", () => {
	let renderer: ReactTestRenderer | undefined;
	afterEach(async () => { await act(async () => renderer?.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); });
	async function readsIn60s(watch?: FilesBackend["watch"]) {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		vi.useFakeTimers();
		const read = vi.fn(() => Promise.reject(Object.assign(new Error("gone"), { status: 404 })));
		const backend = { key: "mac", manifest: read, ...(watch ? { watch } : {}) } as unknown as FilesBackend;
		function Harness() { useWorkspaceManifest(backend, "s1"); return null; }
		await act(async () => { renderer = create(createElement(Harness)); });
		await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
		return read;
	}

	it("reads less often on the timer but at once on a session change", async () => {
		let change = () => {};
		const read = await readsIn60s((_id, onChange) => { change = onChange; return () => {}; });
		expect(read).toHaveBeenCalledTimes(4);
		await act(async () => { change(); await vi.advanceTimersByTimeAsync(0); });
		expect(read).toHaveBeenCalledTimes(5);
	});

	it("keeps reading every 5 s on a backend without session changes", async () => {
		expect(await readsIn60s()).toHaveBeenCalledTimes(13);
	});
});
