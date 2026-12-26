import { describe, expect, it } from "vitest";
import { boundToImage, clampZoom, doubleTapTo, liftAboveKeyboard, pinchTo, readingTopCentre, MAX_FRAME_ZOOM, panZoom, pinchZoom, readingZoom, toggleZoom, unzoomed, unzoomPoint } from "./frameZoom";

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
		// A page filling the pane, so the lift has room within the image.
		const whole = { left: 0, top: 0, width: 400, height: 700 };
		const lifted = liftAboveKeyboard(zoom, { x: 200, y: 500 }, pane, 300, 16, whole).zoom;
		expect(350 + lifted.y + 2.8 * (500 - 350)).toBeLessThanOrEqual(700 - 300 - 16 + 0.001);
		expect(liftAboveKeyboard(unzoomed, { x: 200, y: 500 }, pane, 300, 16, whole)).toEqual({ zoom: unzoomed, restY: 0 });
		// A page filling the height can't move up without showing the letterbox: the page scrolls instead.
		const strip = { left: 0, top: 225, width: 400, height: 250 };
		const reading = readingTopCentre(pane, strip, 2.8);
		const scrolled = liftAboveKeyboard(reading, { x: 200, y: 400 }, pane, 300, 16, strip);
		expect(scrolled.zoom).toEqual(reading);
		expect(scrolled.restY).toBeLessThan(0);
	});
});

describe("panning a letterboxed desktop page", () => {
	// 1280×800 fitted into a 400×700 pane: a 400×250 strip at top 225.
	const pane = { width: 400, height: 700 };
	const frame = { left: 0, top: 225, width: 400, height: 250 };
	const start = readingTopCentre(pane, frame, 2.8);

	it("never pans into the letterbox: at the reading zoom an up-drag scrolls the page and the image stays put", () => {
		const moved = panZoom(start, 0, -300, pane, frame);
		expect(moved.restY).toBeCloseTo(-300);
		expect(moved.zoom.y).toBeCloseTo(start.y);
	});

	it("pans sideways across the image and stops at its edges", () => {
		// Centred: 2.8 × 400 = 1120 wide in a 400 pane, so 360 of travel each way.
		const right = panZoom(start, 100, 0, pane, frame);
		expect(right.restX).toBeCloseTo(0);
		expect(right.zoom.x).toBeCloseTo(start.x + 100);
		const farRight = panZoom(start, 5000, 0, pane, frame);
		expect(farRight.zoom.x).toBeCloseTo(start.x + 360);
		expect(farRight.restX).toBeCloseTo(5000 - 360);
		const far = panZoom(start, -5000, 0, pane, frame);
		expect(far.zoom.x).toBeCloseTo(start.x - 360);
		expect(far.restX).toBeCloseTo(-5000 + 360);
	});
});

describe("opening a page", () => {
	it("starts at the reading zoom with the page's top edge at the pane's top, centred across", () => {
		const pane = { width: 400, height: 700 };
		// Fitted 400×250 strip, letterboxed at top 225.
		const frame = { left: 0, top: 225, width: 400, height: 250 };
		const zoom = readingTopCentre(pane, frame, 2.8);
		expect(zoom.scale).toBeCloseTo(2.8);
		// The frame's top edge is drawn at the pane's top, and its middle at the pane's middle.
		const centreX = 200, centreY = 350;
		expect(centreX + zoom.x + zoom.scale * (frame.left + frame.width / 2 - centreX)).toBeCloseTo(centreX);
		expect(centreY + zoom.y + zoom.scale * (frame.top - centreY)).toBeCloseTo(0);
	});

	it("a page that already fills the pane opens at fit", () => {
		expect(readingTopCentre({ width: 400, height: 700 }, { left: 0, top: 0, width: 400, height: 700 }, 1)).toEqual(unzoomed);
	});
});

describe("zoom and pan under any sequence of gestures", () => {
	function random(seed: number) {
		let state = seed >>> 0;
		return () => { state = (state * 1664525 + 1013904223) >>> 0; return state / 2 ** 32; };
	}
	// The pane's fitted frame for a 1280×800 page, as containBrowserFrame lays it out.
	const fitted = (size: { width: number; height: number }) => {
		const scale = Math.min(size.width / 1280, size.height / 800);
		const width = 1280 * scale, height = 800 * scale;
		return { left: (size.width - width) / 2, top: (size.height - height) / 2, width, height };
	};
	const PANES = [{ width: 400, height: 700 }, { width: 390, height: 600 }, { width: 700, height: 400 }, { width: 1024, height: 700 }];
	const near = (a: number, b: number) => Math.abs(a - b) < 1e-6;
	// Checked from the image's drawn edges, not with the code under test: an
	// axis the image overfills is covered edge to edge; a narrower one is centred.
	const inBounds = (zoom: { scale: number; x: number; y: number }, size: { width: number; height: number }, frame: ReturnType<typeof fitted>) => {
		const axis = (offset: number, centre: number, start: number, length: number, pane: number) => {
			const from = centre + offset + zoom.scale * (start - centre);
			const to = centre + offset + zoom.scale * (start + length - centre);
			return to - from >= pane - 1e-6 ? from <= 1e-6 && to >= pane - 1e-6 : near((from + to) / 2, pane / 2);
		};
		return zoom.scale >= 1 - 1e-9
			&& axis(zoom.x, size.width / 2, frame.left, frame.width, size.width)
			&& axis(zoom.y, size.height / 2, frame.top, frame.height, size.height);
	};

	it("keeps the transform on the image, and scrolls only by drag the image can't absorb, on the drag's own axes (2000 seeds)", () => {
		for (let seed = 1; seed <= 2000; seed++) {
			const next = random(seed);
			let size = PANES[Math.floor(next() * PANES.length)];
			let frame = fitted(size);
			let zoom = readingTopCentre(size, frame, readingZoom(size, frame));
			for (let i = 0; i < 30; i++) {
				const roll = next();
				const point = () => ({ x: next() * size.width, y: next() * size.height });
				const where = `seed ${seed}, step ${i}, roll ${roll.toFixed(3)}, zoom ${JSON.stringify(zoom)}`;
				if (roll < 0.3) {
					zoom = pinchTo(zoom, point(), point(), 0.5 + next() * 2.5, size, frame);
				} else if (roll < 0.7) {
					const axis = next();
					const dx = axis < 0.33 ? 0 : (next() - 0.5) * 800;
					const dy = axis > 0.66 ? 0 : (next() - 0.5) * 800;
					// The pane may just have resized: the transform can be off the image
					// until something bounds it. A pan must not turn that into scroll.
					const stale = next() < 0.2;
					if (stale) { size = PANES[Math.floor(next() * PANES.length)]; frame = fitted(size); }
					const from = boundToImage(zoom, size, frame);
					const moved = panZoom(zoom, dx, dy, size, frame);
					// (b) Movement plus scroll is exactly the drag, never a bounds correction.
					expect(near(moved.zoom.x - from.x + moved.restX, dx), where).toBe(true);
					expect(near(moved.zoom.y - from.y + moved.restY, dy), where).toBe(true);
					// (c) No scroll on an axis the drag didn't move.
					if (dx === 0) expect(near(moved.restX, 0), where).toBe(true);
					if (dy === 0) expect(near(moved.restY, 0), where).toBe(true);
					zoom = moved.zoom;
				} else if (roll < 0.8) {
					zoom = doubleTapTo(zoom, point(), size, frame, readingZoom(size, frame));
				} else if (roll < 0.88) {
					size = PANES[Math.floor(next() * PANES.length)];
					frame = fitted(size);
					zoom = boundToImage(zoom, size, frame);
				} else if (roll < 0.94) {
					zoom = readingTopCentre(size, frame, readingZoom(size, frame));
				} else {
					zoom = liftAboveKeyboard(zoom, point(), size, next() * size.height * 0.6, 16, frame).zoom;
				}
				// (a) Every gesture leaves the transform on the image.
				expect(inBounds(zoom, size, frame), where).toBe(true);
			}
		}
	}, 30_000);
});

describe("worklet definition order", () => {
	// The worklets Babel plugin turns each "worklet" function into a closure
	// made where it is defined, so a function that calls one defined further
	// down captures undefined and throws on device (vitest doesn't run the
	// plugin, so only this check catches it).
	it("defines every function before any function in this file that calls it", async () => {
		const { readFileSync } = await import("node:fs");
		const source = readFileSync(new URL("./frameZoom.ts", import.meta.url), "utf8");
		const starts = [...source.matchAll(/^export function (\w+)\(/gm)].map((match) => ({ name: match[1], at: match.index ?? 0 }));
		const names = starts.map((fn) => fn.name);
		const late: string[] = [];
		starts.forEach((fn, i) => {
			const body = source.slice(fn.at + fn.name.length + 17, starts[i + 1]?.at ?? source.length);
			for (const callee of names) {
				if (callee !== fn.name && new RegExp(`\\b${callee}\\(`).test(body) && names.indexOf(callee) > i) late.push(`${fn.name} calls ${callee}, defined later`);
			}
		});
		expect(late).toEqual([]);
	});
});
