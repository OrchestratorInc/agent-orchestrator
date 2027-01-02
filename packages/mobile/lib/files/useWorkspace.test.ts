import { createElement, useLayoutEffect } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("expo-router", () => ({ useFocusEffect: () => {} }));
vi.mock("react-native", () => ({ AppState: { currentState: "active" } }));
vi.mock("../appStatePoll", () => ({ shouldPoll: () => true }));
vi.mock("../connectionError", () => ({ userFacingError: (_cause: unknown, fallback: string) => fallback }));

import type { FilesBackend } from "./backend";
import type { WorkspaceFileDetail, WorkspaceManifest } from "./api";
import { cachedManifest, rememberManifest, useWorkspaceFile } from "./useWorkspace";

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

describe("the file viewer", () => {
	let renderer: ReactTestRenderer | undefined;
	afterEach(() => {
		act(() => renderer?.unmount());
		renderer = undefined;
		vi.unstubAllGlobals();
	});

	it("opens each file once and lets the reader retry a failed step without showing the previous file", async () => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const first = { path: "a" } as WorkspaceFileDetail;
		const second = { path: "b" } as WorkspaceFileDetail;
		const file = vi.fn<FilesBackend["file"]>()
			.mockResolvedValueOnce(first)
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce(second);
		const backend = { file };
		const read = {};
		let current: ReturnType<typeof useWorkspaceFile>;
		const stale: string[] = [];
		function Viewer({ path, fingerprint }: { path: string; fingerprint: string }) {
			const state = useWorkspaceFile(backend, "session", path, read, fingerprint);
			useLayoutEffect(() => {
				current = state;
				if (state.detail && state.detail.path !== path) stale.push(state.detail.path);
			});
			return null;
		}
		const view = (path: string, fingerprint: string) => createElement(Viewer, { path, fingerprint });
		await act(async () => { renderer = create(view("a", "")); });
		expect(current!.detail).toBe(first);
		await act(async () => { renderer!.update(view("a", "1")); });
		expect(file).toHaveBeenCalledTimes(1);

		await act(async () => { renderer!.update(view("b", "2")); });
		expect(stale).toEqual([]);
		expect(file).toHaveBeenCalledTimes(2);
		expect(current!).toMatchObject({ loading: false, detail: null, error: "Couldn't open this file." });

		await act(async () => { await current.load(); });
		expect(current!.detail).toBe(second);
		expect(current!.error).toBeUndefined();

		file.mockRejectedValueOnce(new Error("offline"));
		await act(async () => { renderer!.update(view("b", "3")); });
		expect(file).toHaveBeenCalledTimes(4);
		expect(current!.detail).toBe(second);

		file.mockImplementationOnce(() => new Promise(() => {}));
		await act(async () => { renderer!.update(view("c", "4")); });
		const signal = file.mock.calls.at(-1)?.[3];
		expect(signal?.aborted).toBe(false);
		act(() => renderer!.unmount());
		renderer = undefined;
		expect(signal?.aborted).toBe(true);
	});
});
