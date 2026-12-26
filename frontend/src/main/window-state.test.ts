// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	captureWindowState,
	readWindowState,
	resolveRestoredWindowState,
	writeWindowState,
	type DisplayWorkArea,
	type PersistedWindowState,
} from "./window-state";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = mkdtempSync(path.join(os.tmpdir(), "ao-window-state-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of tempDirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("window-state", () => {
	it("round-trips persisted bounds and flags through disk", () => {
		const dir = makeTempDir();
		const state: PersistedWindowState = {
			bounds: { x: 120, y: 80, width: 1440, height: 900 },
			maximized: true,
			fullscreen: false,
		};
		writeWindowState(dir, state);
		expect(readWindowState(dir)).toEqual(state);
	});

	it("returns null for missing or malformed state files", () => {
		const dir = makeTempDir();
		expect(readWindowState(dir)).toBeNull();
		writeFileSync(path.join(dir, "window-state.json"), "{not-json", "utf8");
		expect(readWindowState(dir)).toBeNull();
		writeFileSync(path.join(dir, "window-state.json"), JSON.stringify({ bounds: { x: 0, y: 0, width: 0, height: 100 } }), "utf8");
		expect(readWindowState(dir)).toBeNull();
	});

	it("captures normal bounds when maximized, fullscreen, or minimized", () => {
		const normal = { x: 100, y: 50, width: 1280, height: 800 };
		const full = { x: 0, y: 0, width: 2560, height: 1440 };
		expect(
			captureWindowState({
				isMaximized: () => true,
				isMinimized: () => false,
				isFullScreen: () => false,
				getBounds: () => full,
				getNormalBounds: () => normal,
			}),
		).toEqual({ bounds: normal, maximized: true, fullscreen: false });
		expect(
			captureWindowState({
				isMaximized: () => false,
				isMinimized: () => true,
				isFullScreen: () => false,
				getBounds: () => full,
				getNormalBounds: () => normal,
			}),
		).toEqual({ bounds: normal, maximized: false, fullscreen: false });
	});

	it("rejects saved bounds that are off-screen on current displays", () => {
		const displays: DisplayWorkArea[] = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
		const offscreen: PersistedWindowState = {
			bounds: { x: 2400, y: 100, width: 1200, height: 800 },
			maximized: false,
			fullscreen: false,
		};
		expect(resolveRestoredWindowState(offscreen, displays, { minWidth: 960, minHeight: 640 })).toBeNull();
	});

	it("falls back when shrinking a window from a disconnected left display would hide it", () => {
		const displays: DisplayWorkArea[] = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
		const saved: PersistedWindowState = {
			bounds: { x: -2040, y: 180, width: 2200, height: 800 },
			maximized: false,
			fullscreen: false,
		};
		expect(resolveRestoredWindowState(saved, displays, { minWidth: 960, minHeight: 640 })).toBeNull();
		const leftDisplay: DisplayWorkArea = { workArea: { x: -2560, y: 0, width: 2560, height: 1440 } };
		expect(resolveRestoredWindowState(saved, [...displays, leftDisplay], { minWidth: 960, minHeight: 640 })?.bounds).toEqual({ x: -2040, y: 180, width: 1920, height: 800 });
	});

	it("clamps restored bounds between minimum dimensions and the matched display workArea", () => {
		const displays: DisplayWorkArea[] = [{ workArea: { x: 0, y: 0, width: 1440, height: 900 } }];
		const small: PersistedWindowState = {
			bounds: { x: 50, y: 50, width: 500, height: 400 },
			maximized: false,
			fullscreen: true,
		};
		expect(resolveRestoredWindowState(small, displays, { minWidth: 960, minHeight: 640 })).toEqual({
			bounds: { x: 50, y: 50, width: 960, height: 640 },
			maximized: false,
			fullscreen: true,
		});
		const oversized: PersistedWindowState = {
			bounds: { x: 20, y: 20, width: 2560, height: 1440 },
			maximized: false,
			fullscreen: false,
		};
		expect(resolveRestoredWindowState(oversized, displays, { minWidth: 960, minHeight: 640 })).toEqual({
			bounds: { x: 20, y: 20, width: 1440, height: 900 },
			maximized: false,
			fullscreen: false,
		});
	});
});
