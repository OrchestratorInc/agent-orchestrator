// Camera math for the design canvas. A point on the board at (wx, wy) shows
// on screen at (wx * zoom + x, wy * zoom + y), relative to the viewport.

export type Camera = { x: number; y: number; zoom: number };
export type Rect = { x: number; y: number; width: number; height: number };
export type Point = { x: number; y: number };

/**
 * The frame a drawn area lands on, the one it covers most, with the area
 * clipped to that frame in its own pixels; null when it covers none.
 */
export function areaOnFrame<T extends Rect>(frames: readonly T[], area: Rect): { frame: T; rect: Rect } | null {
	let best: { frame: T; rect: Rect } | null = null;
	let bestCover = 0;
	for (const frame of frames) {
		const x = Math.max(area.x, frame.x);
		const y = Math.max(area.y, frame.y);
		const width = Math.min(area.x + area.width, frame.x + frame.width) - x;
		const height = Math.min(area.y + area.height, frame.y + frame.height) - y;
		if (width <= 0 || height <= 0 || width * height <= bestCover) continue;
		bestCover = width * height;
		best = { frame, rect: { x: x - frame.x, y: y - frame.y, width, height } };
	}
	return best;
}

export const MIN_CANVAS_ZOOM = 0.02;
export const MAX_CANVAS_ZOOM = 8;
/** Screen pixels kept clear around content a fit frames. */
export const FIT_PADDING = 48;

/** The levels zoom in and zoom out step through, as in Figma. */
const ZOOM_LEVELS = [0.02, 0.05, 0.1, 0.125, 0.25, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8];

export function clampZoom(zoom: number): number {
	return Math.min(MAX_CANVAS_ZOOM, Math.max(MIN_CANVAS_ZOOM, zoom));
}

/** Scales the camera by factor, keeping the board point under anchor still. */
export function zoomAt(camera: Camera, factor: number, anchor: Point): Camera {
	const zoom = clampZoom(camera.zoom * factor);
	const scale = zoom / camera.zoom;
	return { zoom, x: anchor.x - (anchor.x - camera.x) * scale, y: anchor.y - (anchor.y - camera.y) * scale };
}

/** The next zoom level in (1) or out (-1) from zoom. */
export function steppedCanvasZoom(zoom: number, direction: 1 | -1): number {
	const epsilon = 1e-6;
	if (direction > 0) return ZOOM_LEVELS.find((level) => level > zoom + epsilon) ?? MAX_CANVAS_ZOOM;
	return [...ZOOM_LEVELS].reverse().find((level) => level < zoom - epsilon) ?? MIN_CANVAS_ZOOM;
}

/** Zooms to an exact level around anchor. */
export function zoomTo(camera: Camera, zoom: number, anchor: Point): Camera {
	return zoomAt(camera, clampZoom(zoom) / camera.zoom, anchor);
}

/** The box around every rect, or undefined for none. */
export function boundsOf(rects: readonly Rect[]): Rect | undefined {
	if (rects.length === 0) return undefined;
	let left = Infinity;
	let top = Infinity;
	let right = -Infinity;
	let bottom = -Infinity;
	for (const rect of rects) {
		left = Math.min(left, rect.x);
		top = Math.min(top, rect.y);
		right = Math.max(right, rect.x + rect.width);
		bottom = Math.max(bottom, rect.y + rect.height);
	}
	return { x: left, y: top, width: right - left, height: bottom - top };
}

/**
 * The camera that centres bounds in a viewport of size, as large as fits with
 * padding on every side but never past maxZoom (a fit does not blow small
 * frames up past 100% unless asked).
 */
export function fitCamera(bounds: Rect, viewport: { width: number; height: number }, maxZoom = 1, padding = FIT_PADDING): Camera {
	const availableWidth = Math.max(1, viewport.width - padding * 2);
	const availableHeight = Math.max(1, viewport.height - padding * 2);
	const zoom = clampZoom(Math.min(maxZoom, availableWidth / Math.max(1, bounds.width), availableHeight / Math.max(1, bounds.height)));
	return {
		zoom,
		x: (viewport.width - bounds.width * zoom) / 2 - bounds.x * zoom,
		y: (viewport.height - bounds.height * zoom) / 2 - bounds.y * zoom,
	};
}

/**
 * How far a wheel event pans, in screen pixels. Line and page deltas (a
 * mouse wheel on some systems) become pixels, and Shift turns a vertical
 * wheel sideways, as it does on every design tool.
 */
export function wheelPanDelta(event: Pick<WheelEvent, "deltaMode" | "deltaX" | "deltaY" | "shiftKey">, pageHeight: number): Point {
	const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? pageHeight : 1;
	let dx = event.deltaX * unit;
	let dy = event.deltaY * unit;
	if (event.shiftKey && dx === 0) {
		dx = dy;
		dy = 0;
	}
	return { x: dx, y: dy };
}

/** Whether two cameras show the same view, within a rounding error. */
export function camerasEqual(left: Camera, right: Camera): boolean {
	return Math.abs(left.x - right.x) < 0.5 && Math.abs(left.y - right.y) < 0.5 && Math.abs(left.zoom - right.zoom) < 1e-4;
}

/** Screen pixels an arrow key pans; Shift pans four times as far. */
const ARROW_PAN_PX = 64;

type CanvasKeyAction =
	| { kind: "space" | "fit" | "selection" | "actual" | "comment" | "exitComment" | "move" | "deselect" }
	| { kind: "zoom" | "cycle"; direction: 1 | -1 }
	| { kind: "menu" }
	| { kind: "pan"; dx: number; dy: number };

const ARROW_PANS: Record<string, [number, number]> = { ArrowLeft: [1, 0], ArrowRight: [-1, 0], ArrowUp: [0, 1], ArrowDown: [0, -1] };

/**
 * The frame Tab selects next: frames in reading order (top to bottom, then
 * left to right). Undefined past either end, so focus can leave the canvas.
 */
export function cycleFrame<T extends Rect & { id: string }>(frames: readonly T[], selectedId: string | null, direction: 1 | -1): T | undefined {
	const ordered = [...frames].sort((left, right) => left.y - right.y || left.x - right.x);
	const index = ordered.findIndex((frame) => frame.id === selectedId);
	if (index < 0) return direction > 0 ? ordered[0] : ordered[ordered.length - 1];
	return ordered[index + direction];
}

/** What a key pressed on the canvas does, with Figma's bindings; undefined leaves the key alone. */
export function canvasKeyAction(
	event: Pick<KeyboardEvent, "altKey" | "code" | "ctrlKey" | "key" | "metaKey" | "shiftKey">,
	commenting: boolean,
	hasSelection: boolean,
): CanvasKeyAction | undefined {
	const mod = event.metaKey || event.ctrlKey;
	if (event.key === " " && !mod) return { kind: "space" };
	if (event.shiftKey && !mod && !event.altKey) {
		if (event.code === "Digit1") return { kind: "fit" };
		if (event.code === "Digit2") return { kind: "selection" };
		if (event.code === "Digit0") return { kind: "actual" };
	}
	if (event.key === "=" || event.key === "+") return { kind: "zoom", direction: 1 };
	if (event.key === "-" || event.key === "_") return { kind: "zoom", direction: -1 };
	if (mod && event.key === "0") return { kind: "actual" };
	if (event.key === "Escape") {
		if (commenting) return { kind: "exitComment" };
		return hasSelection ? { kind: "deselect" } : undefined;
	}
	// C picks the annotate tool and V the move tool, as in Figma.
	if (event.key.toLowerCase() === "c" && !mod && !event.altKey && !event.shiftKey) return { kind: "comment" };
	if (event.key.toLowerCase() === "v" && !mod && !event.altKey && !event.shiftKey) return { kind: "move" };
	// Tab walks the selection through the frames, as in Figma.
	if (event.key === "Tab" && !mod && !event.altKey) return { kind: "cycle", direction: event.shiftKey ? -1 : 1 };
	if (hasSelection && (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey && !mod))) return { kind: "menu" };
	const pan = ARROW_PANS[event.key];
	if (pan && !mod && !event.altKey) {
		const step = event.shiftKey ? ARROW_PAN_PX * 4 : ARROW_PAN_PX;
		return { kind: "pan", dx: pan[0] * step, dy: pan[1] * step };
	}
	return undefined;
}

export const CANVAS_FRAME_GAP = 80;
/** The view shape auto-placement keeps the board fitting (backend placementAspect). */
const PLACEMENT_ASPECT = 1.6;
/** How close two spots' fit or area must be to count as equal (backend placementTie). */
const PLACEMENT_TIE = 0.995;
/** How far from the origin a frame can sit (backend canvas.MaxCoordinate). */
const MAX_COORDINATE = 1_000_000;

type PlaceSpot = { x: number; y: number; fit: number; area: number };

function betterSpot(a: PlaceSpot, b: PlaceSpot): boolean {
	if (a.fit < b.fit * PLACEMENT_TIE) return true;
	if (b.fit < a.fit * PLACEMENT_TIE) return false;
	if (a.area < b.area * PLACEMENT_TIE) return true;
	if (b.area < a.area * PLACEMENT_TIE) return false;
	if (a.y !== b.y) return a.y < b.y;
	return a.x < b.x;
}

/** Whether a frame at x, y would overlap a frame or sit closer than the gap to one. */
function crowds(frames: readonly Rect[], x: number, y: number, width: number, height: number): boolean {
	const gap = CANVAS_FRAME_GAP;
	return frames.some((f) => x < f.x + f.width + gap && x + width + gap > f.x && y < f.y + f.height + gap && y + height + gap > f.y);
}

/**
 * Where a new frame without coordinates goes; mirrors backend canvas.nextPlace
 * so the skeleton shown while a frame is drawn sits where the frame lands.
 * It tries the spot right of each frame, below each frame, a new row under
 * each and a new column after each, drops any that crowd a frame, and keeps
 * the one that leaves the board most zoomed in when fitted to the view; on a
 * tie the smaller board wins (holes fill first), then the topmost, then the
 * leftmost. Spots past the board's edge are never chosen.
 */
export function nextCanvasFramePlace(frames: readonly Rect[], width: number, height: number): Point {
	if (frames.length === 0) return { x: 0, y: 0 };
	const gap = CANVAS_FRAME_GAP;
	let minX = frames[0]!.x;
	let minY = frames[0]!.y;
	let maxRight = frames[0]!.x + frames[0]!.width;
	let maxBottom = frames[0]!.y + frames[0]!.height;
	for (let i = 1; i < frames.length; i += 1) {
		const f = frames[i]!;
		if (f.x < minX) minX = f.x;
		if (f.y < minY) minY = f.y;
		if (f.x + f.width > maxRight) maxRight = f.x + f.width;
		if (f.y + f.height > maxBottom) maxBottom = f.y + f.height;
	}
	const seen = new Set<string>();
	const candidates: Point[] = [];
	const add = (x: number, y: number) => {
		if (Math.abs(x) > MAX_COORDINATE || Math.abs(y) > MAX_COORDINATE) return;
		const key = `${x},${y}`;
		if (seen.has(key)) return;
		seen.add(key);
		candidates.push({ x, y });
	};
	add(maxRight + gap, minY);
	add(minX, maxBottom + gap);
	for (const f of frames) {
		add(f.x + f.width + gap, f.y);
		add(f.x, f.y + f.height + gap);
		add(minX, f.y + f.height + gap);
		add(f.x + f.width + gap, minY);
	}
	let best: PlaceSpot | undefined;
	for (const c of candidates) {
		if (crowds(frames, c.x, c.y, width, height)) continue;
		const w = Math.max(maxRight, c.x + width) - Math.min(minX, c.x);
		const h = Math.max(maxBottom, c.y + height) - Math.min(minY, c.y);
		const spot = { x: c.x, y: c.y, fit: Math.max(w / PLACEMENT_ASPECT, h), area: w * h };
		if (!best || betterSpot(spot, best)) best = spot;
	}
	// Every clear spot is past the board's edge: the canvas refuses the frame.
	return best ? { x: best.x, y: best.y } : { x: maxRight + gap, y: minY };
}
