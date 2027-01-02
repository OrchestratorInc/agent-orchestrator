import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";

export type WindowBounds = {
	x: number;
	y: number;
	width: number;
	height: number;
};

export type PersistedWindowState = {
	bounds: WindowBounds;
	maximized: boolean;
	fullscreen: boolean;
};

export type DisplayWorkArea = {
	workArea: WindowBounds;
};

export type WindowStateSource = {
	isMaximized(): boolean;
	isMinimized(): boolean;
	isFullScreen(): boolean;
	getBounds(): WindowBounds;
	getNormalBounds(): WindowBounds;
};

const WINDOW_STATE_FILENAME = "window-state.json";
const WINDOW_TRANSLUCENCY_FILENAME = "window-translucency.json";
const MIN_VISIBLE_WIDTH = 100;
const MIN_VISIBLE_HEIGHT = 40;

function isFiniteNumber(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

function isValidBounds(value: unknown): value is WindowBounds {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Record<string, unknown>;
	return (
		isFiniteNumber(candidate.x) &&
		isFiniteNumber(candidate.y) &&
		isFiniteNumber(candidate.width) &&
		isFiniteNumber(candidate.height) &&
		candidate.width > 0 &&
		candidate.height > 0
	);
}

export function captureWindowState(window: WindowStateSource): PersistedWindowState {
	const maximized = window.isMaximized();
	const fullscreen = window.isFullScreen();
	// Maximized, fullscreen, and minimized windows keep their pre-maximized normal
	// bounds so restoring after a restart returns to the expected size. (On macOS,
	// Electron reports isMaximized() as false while minimized.)
	const raw = maximized || fullscreen || window.isMinimized() ? window.getNormalBounds() : window.getBounds();
	return {
		bounds: {
			x: Math.round(raw.x),
			y: Math.round(raw.y),
			width: Math.round(raw.width),
			height: Math.round(raw.height),
		},
		maximized,
		fullscreen,
	};
}

export function readWindowState(dir: string): PersistedWindowState | null {
	let raw: string;
	try {
		raw = readFileSync(path.join(dir, WINDOW_STATE_FILENAME), "utf8");
	} catch {
		return null;
	}
	try {
		const parsed = JSON.parse(raw) as Record<string, unknown> | null;
		if (!parsed || typeof parsed !== "object" || !isValidBounds(parsed.bounds)) return null;
		return {
			bounds: {
				x: Math.round(parsed.bounds.x),
				y: Math.round(parsed.bounds.y),
				width: Math.round(parsed.bounds.width),
				height: Math.round(parsed.bounds.height),
			},
			maximized: parsed.maximized === true,
			fullscreen: parsed.fullscreen === true,
		};
	} catch {
		return null;
	}
}

export function writeWindowState(dir: string, state: PersistedWindowState): void {
	try {
		mkdirSync(dir, { recursive: true });
		const target = path.join(dir, WINDOW_STATE_FILENAME);
		const tmp = `${target}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(state), "utf8");
		renameSync(tmp, target);
	} catch (error) {
		console.warn("AO: failed to persist window state:", error);
	}
}

export function readWindowTranslucencyPreference(dir: string): boolean {
	try {
		const raw = readFileSync(path.join(dir, WINDOW_TRANSLUCENCY_FILENAME), "utf8");
		const parsed = JSON.parse(raw) as { enabled?: unknown } | null;
		if (parsed && typeof parsed === "object" && typeof parsed.enabled === "boolean") {
			return parsed.enabled;
		}
	} catch {
		// Absent or unreadable: default to macOS translucency enabled.
	}
	return true;
}

export function writeWindowTranslucencyPreference(dir: string, enabled: boolean): boolean {
	try {
		mkdirSync(dir, { recursive: true });
		const target = path.join(dir, WINDOW_TRANSLUCENCY_FILENAME);
		const tmp = `${target}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify({ enabled }), "utf8");
		renameSync(tmp, target);
		return true;
	} catch (error) {
		console.warn("AO: failed to persist window translucency preference:", error);
		return false;
	}
}

function overlapsWorkArea(bounds: WindowBounds, area: WindowBounds): boolean {
	const overlapX = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
	const overlapY = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
	return overlapX >= MIN_VISIBLE_WIDTH && overlapY >= MIN_VISIBLE_HEIGHT;
}

export function resolveRestoredWindowState(
	saved: PersistedWindowState | null,
	displays: readonly DisplayWorkArea[],
	minSize: { minWidth: number; minHeight: number },
): PersistedWindowState | null {
	if (!saved) return null;
	const candidate: WindowBounds = {
		x: Math.round(saved.bounds.x),
		y: Math.round(saved.bounds.y),
		width: Math.max(minSize.minWidth, Math.round(saved.bounds.width)),
		height: Math.max(minSize.minHeight, Math.round(saved.bounds.height)),
	};
	const matched = displays.find((display) => overlapsWorkArea(candidate, display.workArea));
	if (!matched) {
		return null;
	}
	const bounds: WindowBounds = {
		x: candidate.x,
		y: candidate.y,
		width: Math.max(minSize.minWidth, Math.min(candidate.width, matched.workArea.width)),
		height: Math.max(minSize.minHeight, Math.min(candidate.height, matched.workArea.height)),
	};
	if (!displays.some((display) => overlapsWorkArea(bounds, display.workArea))) return null;
	return {
		bounds,
		maximized: saved.maximized,
		fullscreen: saved.fullscreen,
	};
}
