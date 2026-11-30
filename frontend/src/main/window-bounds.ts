import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BaseWindow, Rectangle } from "electron";

export interface SavedWindowBounds extends Rectangle {
	maximized: boolean;
}

function isSavedWindowBounds(value: unknown): value is SavedWindowBounds {
	if (typeof value !== "object" || value === null) return false;
	const { x, y, width, height, maximized }: Partial<Record<keyof SavedWindowBounds, unknown>> = value;
	return [x, y, width, height].every(Number.isFinite) && Number(width) > 0 && Number(height) > 0 && typeof maximized === "boolean";
}

/**
 * The bounds saved at the last close, or undefined when there are none or they
 * no longer fit a connected display: the title bar's middle must sit on a work
 * area at least as large as the window, so the window can always be reached.
 */
export function readWindowBounds(file: string, workAreas: readonly Rectangle[]): SavedWindowBounds | undefined {
	let saved: unknown;
	try {
		saved = JSON.parse(readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
	if (!isSavedWindowBounds(saved)) return undefined;
	const titleX = saved.x + saved.width / 2;
	const fits = workAreas.some(
		(area) =>
			titleX >= area.x &&
			titleX < area.x + area.width &&
			saved.y >= area.y &&
			saved.y < area.y + area.height &&
			saved.width <= area.width &&
			saved.height <= area.height,
	);
	return fits ? saved : undefined;
}

/** Saves the window's normal (unmaximized, windowed) bounds and whether it is maximized. */
export function saveWindowBounds(file: string, window: Pick<BaseWindow, "getNormalBounds" | "isMaximized">): void {
	const saved: SavedWindowBounds = { ...window.getNormalBounds(), maximized: window.isMaximized() };
	mkdirSync(path.dirname(file), { recursive: true });
	const temporary = `${file}.tmp`;
	writeFileSync(temporary, JSON.stringify(saved), { encoding: "utf8", mode: 0o600 });
	renameSync(temporary, file);
}
