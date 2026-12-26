import { describe, expect, it, vi } from "vitest";
import type { ArtifactSnapshotJob } from "../shared/artifact-snapshot";
import { createArtifactSnapshotRenderer } from "./artifact-snapshot-window";
import { createArtifactSnapshotStore, SNAPSHOT_DROPPED, SnapshotCancelledError } from "./artifact-snapshots";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const job = (name: string): ArtifactSnapshotJob => ({
	sessionId: "s1",
	path: name,
	name,
	kind: "html",
	updatedAt: "2026-11-10T10:00:00Z",
	sessionTitle: "Session",
	theme: "dark",
	styleTheme: "",
});

describe("the snapshot renderer without the app window", () => {
	it("opens no window while the app window is closed, and says why", async () => {
		const created = vi.fn();
		class FakeWindow {
			constructor() {
				created();
			}
		}
		const renderer = createArtifactSnapshotRenderer({ BrowserWindow: FakeWindow as never, pageUrl: () => "app://renderer/artifact-snapshot.html", preload: "preload.js", remotePages: { isRenderUrl: () => false, isArtifactUrl: () => false }, shellOpen: () => false });
		await expect(renderer.render(job("a.html"))).rejects.toBeInstanceOf(SnapshotCancelledError);
		expect(created).not.toHaveBeenCalled();
	});

	it("opens no window for the requests still queued when the app window closes", async () => {
		const directory = await fs.mkdtemp(path.join(os.tmpdir(), "ao-snapshot-window-"));
		try {
			let shell = true;
			const created = vi.fn();
			const handlers = new Map<string, (event: object) => void>();
			let pageLoaded: () => void = () => undefined;
			const loading = new Promise<void>((resolve) => {
				pageLoaded = resolve;
			});
			// A window whose page loads only when told to, so the first render is under way while the shell closes.
			class FakeWindow {
				webContents = {
					setWindowOpenHandler: () => undefined,
					mainFrame: { processId: 1, routingId: 1 },
					on: (name: string, handler: (event: object) => void) => handlers.set(name, handler),
					setAudioMuted: () => undefined,
					setFrameRate: () => undefined,
					loadURL: () => loading,
					startPainting: () => undefined,
					stopPainting: () => undefined,
					executeJavaScript: () => Promise.reject(new Error("the window is gone")),
				};
				constructor(options: object) {
					created(options);
				}
				once() {}
				isDestroyed() {
					return false;
				}
				destroy() {}
			}
			const renderer = createArtifactSnapshotRenderer({ BrowserWindow: FakeWindow as never, pageUrl: () => "app://renderer/artifact-snapshot.html", preload: "preload.js", remotePages: { isRenderUrl: () => false, isArtifactUrl: (url) => url.startsWith("http://ao-preview-0123.") }, shellOpen: () => shell });
			const store = createArtifactSnapshotStore({ directory, render: renderer.render, gapMs: 0 });
			const first = store.request(job("first.html"));
			await vi.waitFor(() => expect(created).toHaveBeenCalledTimes(1));
			// The artifact it draws is held to its place, as in the app's own window.
			const preventDefault = vi.fn();
			handlers.get("will-frame-navigate")?.({ isMainFrame: false, frame: { url: "http://ao-preview-0123.localhost:4000/a.html" }, initiator: { processId: 2, routingId: 1 }, url: "https://docs.example/", preventDefault });
			expect(preventDefault).toHaveBeenCalledOnce();
			expect(created).toHaveBeenCalledWith(expect.objectContaining({ webPreferences: expect.objectContaining({ disableBlinkFeatures: "SharedWorker" }) }));
			const queued = [1, 2, 3].map((n) => store.request(job(`queued-${n}.html`)));
			// A request reads the disk cache before it joins the queue; let all three get there.
			await new Promise((resolve) => setTimeout(resolve, 50));
			// What main does when the shell window closes.
			shell = false;
			store.cancel();
			renderer.close();
			expect(await Promise.all(queued)).toEqual([SNAPSHOT_DROPPED, SNAPSHOT_DROPPED, SNAPSHOT_DROPPED]);
			// The render under way ends, and the queue has nothing left to start.
			pageLoaded();
			expect(await first).toBeNull();
			expect(await store.request(job("after.html"))).toBeNull();
			expect(created).toHaveBeenCalledTimes(1);
		} finally {
			await fs.rm(directory, { recursive: true, force: true });
		}
	});

	it("gives the window a 5:4 job's shape before it draws, and leaves a 16:9 job's as the window opened", async () => {
		const sized: Array<[number, number]> = [];
		class FakeWindow {
			webContents = {
				setWindowOpenHandler: () => undefined,
				on: () => undefined,
				setAudioMuted: () => undefined,
				setFrameRate: () => undefined,
				loadURL: () => Promise.resolve(),
				startPainting: () => undefined,
				stopPainting: () => undefined,
				// The page fails at once, so the render ends right after sizing the window.
				executeJavaScript: () => Promise.reject(new Error("no page")),
			};
			once() {}
			isDestroyed() {
				return false;
			}
			destroy() {}
			setContentSize(width: number, height: number) {
				sized.push([width, height]);
			}
		}
		const renderer = createArtifactSnapshotRenderer({ BrowserWindow: FakeWindow as never, pageUrl: () => "app://renderer/artifact-snapshot.html", preload: "preload.js", remotePages: { isRenderUrl: () => false, isArtifactUrl: () => false }, shellOpen: () => true });
		await expect(renderer.render(job("wide.html"))).rejects.toThrow();
		expect(sized).toEqual([]);
		await expect(renderer.render({ ...job("tile.html"), size: "5:4" })).rejects.toThrow();
		expect(sized).toEqual([[640, 512]]);
		renderer.close();
	});
});
