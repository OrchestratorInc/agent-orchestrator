import { describe, expect, it } from "vitest";
import { clampZoom, liftAboveKeyboard, readingTopLeft, MAX_FRAME_ZOOM, panZoom, pinchZoom, readingZoom, toggleZoom, unzoomed, unzoomPoint } from "./frameZoom";

const size = { width: 400, height: 600 };

function expectPoint(actual: { x: number; y: number }, expected: { x: number; y: number }) {
	expect(actual.x).toBeCloseTo(expected.x);
	expect(actual.y).toBeCloseTo(expected.y);
}

describe("live browser zoom", () => {
	it("leaves points alone at the desktop's own size", () => {
		expectPoint(unzoomPoint({ x: 30, y: 500 }, unzoomed, size), { x: 30, y: 500 });
	});

	it("maps a tap on a zoomed frame back to the spot drawn under the finger", () => {
		// Doubled about the centre and moved left: the centre now shows (250, 300).
		const zoom = { scale: 2, x: -100, y: 0 };
		expectPoint(unzoomPoint({ x: 200, y: 300 }, zoom, size), { x: 250, y: 300 });
		expectPoint(unzoomPoint({ x: 0, y: 0 }, zoom, size), { x: 150, y: 150 });
	});

	it("keeps the spot under the fingers there while they spread", () => {
		const focal = { x: 100, y: 120 };
		const zoom = pinchZoom(unzoomed, focal, focal, 2, size);
		expect(zoom.scale).toBe(2);
		expectPoint(unzoomPoint(focal, zoom, size), focal);
	});

	it("pans with the fingers as they move together", () => {
		const start = { scale: 2, x: 0, y: 0 };
		const zoom = pinchZoom(start, { x: 200, y: 300 }, { x: 240, y: 280 }, 1, size);
		expectPoint(zoom, { x: 40, y: -20 });
		expectPoint(unzoomPoint({ x: 240, y: 280 }, zoom, size), unzoomPoint({ x: 200, y: 300 }, start, size));
	});

	it("never shrinks the frame below its fitted size or past the readable limit", () => {
		expect(pinchZoom(unzoomed, { x: 10, y: 10 }, { x: 10, y: 10 }, 0.3, size)).toMatchObject({ scale: 1 });
		expect(pinchZoom({ scale: 3, x: 0, y: 0 }, { x: 0, y: 0 }, { x: 0, y: 0 }, 5, size).scale).toBe(MAX_FRAME_ZOOM);
	});

	it("stops a zoomed frame at the screen's edges", () => {
		expect(clampZoom({ scale: 2, x: 900, y: -900 }, size)).toEqual({ scale: 2, x: 200, y: -300 });
		const flat = clampZoom({ scale: 1, x: 50, y: 50 }, size);
		expect(Math.abs(flat.x)).toBe(0);
		expect(Math.abs(flat.y)).toBe(0);
	});
});

describe("reading the page on a phone", () => {
	const pane = { width: 400, height: 700 };
	// A 1280×800 page fitted to a 400-wide pane: 400×250, letterboxed.
	const fitted = { width: 400, height: 250 };

	it("reading zoom fills the pane's height, capped at the maximum", () => {
		expect(readingZoom(pane, fitted)).toBeCloseTo(2.8);
		expect(readingZoom({ width: 400, height: 2000 }, fitted)).toBe(MAX_FRAME_ZOOM);
		expect(readingZoom(pane, { width: 400, height: 700 })).toBe(1);
	});

	it("double-tap zooms in at the tap, keeping that spot under the finger, then back to fit", () => {
		const tap = { x: 100, y: 350 };
		const zoomed = toggleZoom(unzoomed, tap, pane, 2.8);
		expect(zoomed.scale).toBeCloseTo(2.8);
		const under = unzoomPoint(tap, zoomed, pane);
		expect(under.x).toBeCloseTo(tap.x);
		expect(under.y).toBeCloseTo(tap.y);
		expect(toggleZoom(zoomed, tap, pane, 2.8)).toEqual(unzoomed);
	});

	it("a drag pans the zoomed view; what the edge stops is left over to scroll the page", () => {
		const zoom = { scale: 2, x: 0, y: 0 };
		// Reach at 2x: 200 sideways, 350 up or down.
		// A frame filling the whole pane: it can move as far as the zoom has grown it.
		const whole = { left: 0, top: 0, width: 400, height: 700 };
		expect(panZoom(zoom, 50, -30, pane, whole)).toEqual({ zoom: { scale: 2, x: 50, y: -30 }, restX: 0, restY: 0 });
		expect(panZoom({ ...zoom, y: -340 }, 0, -30, pane, whole)).toEqual({ zoom: { scale: 2, x: 0, y: -350 }, restX: 0, restY: -20 });
		// At fit nothing pans: the whole drag scrolls the page.
		expect(panZoom(unzoomed, 10, 20, pane, whole)).toEqual({ zoom: unzoomed, restX: 10, restY: 20 });
	});

	it("lifts a tapped field above the keyboard while zoomed, and leaves a fitted page alone", () => {
		const zoom = { scale: 2.8, x: 0, y: 0 };
		// The field was tapped at viewport y 500, drawn at 350 + 2.8 × 150 = 770 at this zoom.
		const lifted = liftAboveKeyboard(zoom, { x: 200, y: 500 }, pane, 300, 16);
		expect(350 + lifted.y + 2.8 * (500 - 350)).toBeLessThanOrEqual(700 - 300 - 16 + 0.001);
		expect(liftAboveKeyboard(unzoomed, { x: 200, y: 500 }, pane, 300, 16)).toEqual(unzoomed);
	});
});

describe("panning a letterboxed desktop page", () => {
	// 1280×800 fitted into a 400×700 pane: a 400×250 strip at top 225.
	const pane = { width: 400, height: 700 };
	const frame = { left: 0, top: 225, width: 400, height: 250 };
	const start = readingTopLeft(pane, frame, 2.8);

	it("never pans into the letterbox: at the reading zoom an up-drag scrolls the page and the image stays put", () => {
		const moved = panZoom(start, 0, -300, pane, frame);
		expect(moved.restY).toBeCloseTo(-300);
		expect(moved.zoom.y).toBeCloseTo(start.y);
	});

	it("pans sideways across the image and stops at its edges", () => {
		// The top-left start is at the image's left edge: further right is page scroll, left pans.
		const right = panZoom(start, 100, 0, pane, frame);
		expect(right.restX).toBeCloseTo(100);
		expect(right.zoom.x).toBeCloseTo(start.x);
		const left = panZoom(start, -100, 0, pane, frame);
		expect(left.restX).toBeCloseTo(0);
		expect(left.zoom.x).toBeCloseTo(start.x - 100);
		// The image's right edge: 2.8 × 400 = 1120 wide, so 720 of travel in all.
		const far = panZoom(start, -5000, 0, pane, frame);
		expect(far.zoom.x).toBeCloseTo(start.x - 720);
		expect(far.restX).toBeCloseTo(-5000 + 720);
	});
});

describe("opening a page", () => {
	it("starts at the reading zoom with the page's top-left corner in the pane's top-left", () => {
		const pane = { width: 400, height: 700 };
		// Fitted 400×250 strip, letterboxed at top 225.
		const frame = { left: 0, top: 225, width: 400, height: 250 };
		const zoom = readingTopLeft(pane, frame, 2.8);
		expect(zoom.scale).toBeCloseTo(2.8);
		// The frame's top-left corner is drawn at the pane's top-left.
		const centreX = 200, centreY = 350;
		expect(centreX + zoom.x + zoom.scale * (frame.left - centreX)).toBeCloseTo(0);
		expect(centreY + zoom.y + zoom.scale * (frame.top - centreY)).toBeCloseTo(0);
	});

	it("a page that already fills the pane opens at fit", () => {
		expect(readingTopLeft({ width: 400, height: 700 }, { left: 0, top: 0, width: 400, height: 700 }, 1)).toEqual(unzoomed);
	});
});
