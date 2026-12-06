/**
 * The live browser's pinch zoom, as plain functions the gesture worklets call
 * on the UI thread. A zoom scales the viewport about its centre and then moves
 * it by an offset, which is how the transform `[translate, scale]` draws it.
 */

export type FramePoint = { x: number; y: number };
export type FrameSize = { width: number; height: number };
export type FrameZoom = { scale: number; x: number; y: number };

/** Close enough to the desktop's size that a dirty pinch lands back on it. */
export const FRAME_ZOOM_SNAP = 1.05;
/** Past this the JPEG frame is too soft to read anything new. */
export const MAX_FRAME_ZOOM = 4;

export const unzoomed: FrameZoom = { scale: 1, x: 0, y: 0 };

/** Where a point on screen lies on the unzoomed viewport, so a tap or a drag reaches the page under the finger. */
export function unzoomPoint(point: FramePoint, zoom: FrameZoom, size: FrameSize): FramePoint {
	"worklet";
	const centreX = size.width / 2;
	const centreY = size.height / 2;
	return {
		x: centreX + (point.x - centreX - zoom.x) / zoom.scale,
		y: centreY + (point.y - centreY - zoom.y) / zoom.scale,
	};
}

/** Keeps a zoomed viewport covering the screen: it can move only as far as its scale has grown it. */
export function clampZoom(zoom: FrameZoom, size: FrameSize): FrameZoom {
	"worklet";
	const reachX = ((zoom.scale - 1) * size.width) / 2;
	const reachY = ((zoom.scale - 1) * size.height) / 2;
	return {
		scale: zoom.scale,
		x: Math.min(reachX, Math.max(-reachX, zoom.x)),
		y: Math.min(reachY, Math.max(-reachY, zoom.y)),
	};
}

/**
 * The zoom a pinch has reached. What was under the fingers when it began stays
 * under them, so spreading them magnifies that spot and moving them together
 * pans across the page.
 */
export function pinchZoom(start: FrameZoom, startFocal: FramePoint, focal: FramePoint, pinchScale: number, size: FrameSize): FrameZoom {
	"worklet";
	const scale = Math.min(MAX_FRAME_ZOOM, Math.max(1, start.scale * pinchScale));
	const anchor = unzoomPoint(startFocal, start, size);
	const centreX = size.width / 2;
	const centreY = size.height / 2;
	return clampZoom({
		scale,
		x: focal.x - centreX - scale * (anchor.x - centreX),
		y: focal.y - centreY - scale * (anchor.y - centreY),
	}, size);
}

/**
 * The zoom that makes a fitted page fill the pane's height: on a portrait
 * phone a 1280×800 desktop page fits as a thin strip, and filling the height
 * makes its text readable. Never below fit, never past the frame's limit.
 */
export function readingZoom(pane: FrameSize, fitted: FrameSize): number {
	"worklet";
	if (fitted.height <= 0) return 1;
	return Math.min(MAX_FRAME_ZOOM, Math.max(1, pane.height / fitted.height));
}

/** Double-tap: to the reading zoom at the tap (that spot stays under the finger), or back to fit. */
export function toggleZoom(zoom: FrameZoom, point: FramePoint, size: FrameSize, reading: number): FrameZoom {
	"worklet";
	if (zoom.scale >= FRAME_ZOOM_SNAP || reading < FRAME_ZOOM_SNAP) return unzoomed;
	return pinchZoom(zoom, point, point, reading / zoom.scale, size);
}

export type FrameRect = { left: number; top: number; width: number; height: number };

/**
 * Keeps the zoomed frame, not the pane, in view: an image wider than the pane
 * covers it edge to edge, a narrower one stays wholly inside. The letterbox
 * around a fitted desktop page is never panned into.
 */
export function clampToFrame(zoom: FrameZoom, size: FrameSize, frame: FrameRect): FrameZoom {
	"worklet";
	const axis = (offset: number, centre: number, start: number, length: number, pane: number) => {
		const from = centre + zoom.scale * (start - centre);
		const to = centre + zoom.scale * (start + length - centre);
		// Bounds on the offset: the frame's edges against the pane's.
		const low = to - from >= pane ? pane - to : -from;
		const high = to - from >= pane ? -from : pane - to;
		return Math.min(high, Math.max(low, offset));
	};
	return {
		scale: zoom.scale,
		x: axis(zoom.x, size.width / 2, frame.left, frame.width, size.width),
		y: axis(zoom.y, size.height / 2, frame.top, frame.height, size.height),
	};
}

/**
 * One finger moving a zoomed view. The view moves as far as the image's edges
 * let it; what they stop is left over, for the page itself to scroll. At the
 * reading zoom a fitted desktop page exactly fills the pane's height, so an
 * up or down drag scrolls the page straight away.
 */
export function panZoom(zoom: FrameZoom, dx: number, dy: number, size: FrameSize, frame: FrameRect): { zoom: FrameZoom; restX: number; restY: number } {
	"worklet";
	if (zoom.scale <= 1) return { zoom, restX: dx, restY: dy };
	const next = clampToFrame({ scale: zoom.scale, x: zoom.x + dx, y: zoom.y + dy }, size, frame);
	return { zoom: next, restX: dx - (next.x - zoom.x), restY: dy - (next.y - zoom.y) };
}

/**
 * Keeps a tapped field visible when the keyboard opens: moves a zoomed view up
 * until the tap point (in unzoomed viewport points) sits `margin` above the
 * keyboard. A fitted page shows whole and is not moved.
 */
export function liftAboveKeyboard(zoom: FrameZoom, point: FramePoint, size: FrameSize, keyboardHeight: number, margin: number): FrameZoom {
	"worklet";
	if (zoom.scale <= 1 || keyboardHeight <= 0) return zoom;
	const centreY = size.height / 2;
	const drawnY = centreY + zoom.y + zoom.scale * (point.y - centreY);
	const limit = size.height - keyboardHeight - margin;
	if (drawnY <= limit) return zoom;
	return clampZoom({ ...zoom, y: zoom.y - (drawnY - limit) }, size);
}

/**
 * Where a page opens: at the reading zoom with its top-left corner (logo,
 * navigation, a sign-in or search field) in the pane's top-left, readable
 * without a gesture. `frame` is the fitted frame in unzoomed pane points.
 */
export function readingTopLeft(size: FrameSize, frame: { left: number; top: number; width: number; height: number }, reading: number): FrameZoom {
	"worklet";
	if (reading < FRAME_ZOOM_SNAP) return unzoomed;
	const centreX = size.width / 2;
	const centreY = size.height / 2;
	return clampZoom({
		scale: reading,
		x: reading * (centreX - frame.left) - centreX,
		y: reading * (centreY - frame.top) - centreY,
	}, size);
}
