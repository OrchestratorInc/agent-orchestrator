import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readWindowBounds, saveWindowBounds } from "./window-bounds";

const laptop = { x: 0, y: 25, width: 1512, height: 920 };
const leftMonitor = { x: -2560, y: -300, width: 2560, height: 1415 };

function boundsFile(): string {
	return path.join(mkdtempSync(path.join(os.tmpdir(), "window-bounds-")), "nested", "window-bounds.json");
}

function save(file: string, bounds: { x: number; y: number; width: number; height: number }, maximized = false): void {
	saveWindowBounds(file, { getNormalBounds: () => bounds, isMaximized: () => maximized });
}

describe("window bounds", () => {
	it("restores the size, position and maximized state saved at close", () => {
		const file = boundsFile();
		save(file, { x: 140, y: 60, width: 1100, height: 700 }, true);
		expect(readWindowBounds(file, [laptop])).toEqual({ x: 140, y: 60, width: 1100, height: 700, maximized: true });
	});

	it("restores a window on a second display left of and above the primary one", () => {
		const file = boundsFile();
		save(file, { x: -2000, y: -200, width: 1600, height: 1000 });
		expect(readWindowBounds(file, [laptop, leftMonitor])).toMatchObject({ x: -2000, y: -200 });
	});

	it("falls back to the default once that display is gone", () => {
		const file = boundsFile();
		save(file, { x: -2000, y: -200, width: 1600, height: 1000 });
		expect(readWindowBounds(file, [laptop])).toBeUndefined();
	});

	it.each([
		["the title bar is above the work area", { x: 100, y: 0, width: 1000, height: 700 }],
		["the title bar's middle is past the right edge", { x: 1000, y: 100, width: 1100, height: 700 }],
		["the window is taller than the work area", { x: 0, y: 25, width: 1000, height: 1000 }],
	])("falls back to the default when %s", (_case, bounds) => {
		const file = boundsFile();
		save(file, bounds);
		expect(readWindowBounds(file, [laptop])).toBeUndefined();
	});

	it.each([
		["missing", undefined],
		["not JSON", "{"],
		["missing a field", JSON.stringify({ x: 0, y: 25, width: 1000, maximized: false })],
		["zero-sized", JSON.stringify({ x: 0, y: 25, width: 0, height: 700, maximized: false })],
	])("falls back to the default when the file is %s", (_case, contents) => {
		const file = boundsFile();
		if (contents !== undefined) {
			save(file, laptop);
			writeFileSync(file, contents);
		}
		expect(readWindowBounds(file, [laptop])).toBeUndefined();
	});
});
