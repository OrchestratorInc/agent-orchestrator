import { describe, expect, it } from "vitest";
import { radius } from "../tokens";
import { cameraPanelFrame, cameraPanelRest, DRAG_DISMISS_DISTANCE, DRAG_DISMISS_VELOCITY, dragOffset, dragShrink, PANEL_INSET, PANEL_MAX_HEIGHT_SHARE, pinchedZoom, panelFootGap, shouldDismissDrag, throwTarget } from "./cameraPanelLayout";

describe("cameraPanelFrame", () => {
	it("spans a phone's full width at the photo's 3:4, squared off at its foot", () => {
		const frame = cameraPanelFrame({ width: 440, height: 956 }, true);
		expect(frame).toMatchObject({ width: 440, height: Math.round((440 * 4) / 3), bottomCorner: 0, flush: true });
	});

	it("floats as a card that keeps the page in view above it on a short or wide screen", () => {
		const frame = cameraPanelFrame({ width: 1024, height: 1366 }, true);
		expect(frame.height).toBe(Math.round(1366 * PANEL_MAX_HEIGHT_SHARE));
		expect(frame.width).toBe(Math.round((frame.height * 3) / 4));
		expect(frame).toMatchObject({ bottomCorner: frame.corner, flush: false });
	});

	it("runs its corners concentric with a rounded screen, and plainer elsewhere", () => {
		expect(cameraPanelFrame({ width: 440, height: 956 }, true).corner).toBeGreaterThan(radius.xxl);
		expect(cameraPanelFrame({ width: 412, height: 915 }, false).corner).toBe(radius.xxl);
	});
});

describe("pinchedZoom", () => {
	it("zooms in as the fingers spread and back out as they close, on both platforms", () => {
		for (const platform of ["ios", "android"] as const) {
			const zoomedIn = pinchedZoom(platform, 0, 2);
			expect(zoomedIn).toBeGreaterThan(0);
			expect(pinchedZoom(platform, zoomedIn, 0.5)).toBeLessThan(zoomedIn);
		}
	});

	it("leaves the zoom alone until the fingers move", () => {
		expect(pinchedZoom("ios", 0.2, 1)).toBeCloseTo(0.2);
		expect(pinchedZoom("android", 0.4, 1)).toBeCloseTo(0.4);
	});

	it("stays within the camera's range", () => {
		expect(pinchedZoom("ios", 0, 0.1)).toBe(0);
		expect(pinchedZoom("ios", 0.9, 1000)).toBe(1);
		expect(pinchedZoom("android", 0.9, 10)).toBe(1);
	});
});

describe("cameraPanelRest", () => {
	it("stands a flush panel on the screen's foot, edge to edge", () => {
		const frame = cameraPanelFrame({ width: 440, height: 956 }, true);
		expect(cameraPanelRest(frame, { width: 440, height: 956 }, 34)).toEqual({ x: 0, y: 956 - frame.height, width: 440, height: frame.height, corner: frame.corner, bottomCorner: 0 });
		const square = cameraPanelFrame({ width: 412, height: 915 }, false);
		expect(cameraPanelRest(square, { width: 412, height: 915 }, 24).y).toBe(915 - square.height);
	});

	it("centres a floating card above the foot, clearing the system bar only on a square-cornered screen", () => {
		const rounded = cameraPanelFrame({ width: 1024, height: 1366 }, true);
		expect(cameraPanelRest(rounded, { width: 1024, height: 1366 }, 20)).toEqual({ x: (1024 - rounded.width) / 2, y: 1366 - PANEL_INSET - rounded.height, width: rounded.width, height: rounded.height, corner: rounded.corner, bottomCorner: rounded.corner });
		const square = cameraPanelFrame({ width: 1024, height: 1366 }, false);
		expect(cameraPanelRest(square, { width: 1024, height: 1366 }, 24).y).toBe(1366 - PANEL_INSET - 24 - square.height);
	});
});

describe("panelFootGap", () => {
	it("lifts a flush panel's controls above the home indicator or navigation bar", () => {
		const flush = cameraPanelFrame({ width: 440, height: 956 }, true);
		expect(panelFootGap(flush, 34)).toBeGreaterThan(34);
		expect(panelFootGap(flush, 0)).toBe(panelFootGap(cameraPanelFrame({ width: 1024, height: 1366 }, true), 34));
	});
});

describe("dragging the panel away", () => {
	const far = DRAG_DISMISS_DISTANCE * 1.05;
	const near = DRAG_DISMISS_DISTANCE * 0.5;

	it("goes straight down or down towards a bottom corner, never up or across", () => {
		expect(dragOffset(30, 80)).toEqual({ x: 30, y: 80 });
		expect(dragOffset(-200, 80)).toEqual({ x: -80, y: 80 });
		expect(dragOffset(200, 80)).toEqual({ x: 80, y: 80 });
		expect(dragOffset(300, 0)).toEqual({ x: 0, y: 0 });
		expect(dragOffset(-30, -80)).toEqual({ x: 0, y: 0 });
	});

	it("closes once dragged far enough down or towards a bottom corner", () => {
		for (const [x, y] of [[0, 1], [0.7, 0.7], [-0.7, 0.7]]) {
			expect(shouldDismissDrag(x * far, y * far, 0, 0)).toBe(true);
			expect(shouldDismissDrag(x * near, y * near, 0, 0)).toBe(false);
		}
	});

	it("never closes on a drag up or straight across", () => {
		for (const [x, y] of [[0, -1], [0.7, -0.7], [1, 0], [-1, 0], [1, 0.2]]) {
			expect(shouldDismissDrag(x * far * 3, y * far * 3, 0, 0)).toBe(false);
		}
	});

	it("never closes on a long drag that is mostly sideways, though the panel follows it down a little", () => {
		expect(shouldDismissDrag(300, 70, 0, 0)).toBe(false);
		expect(shouldDismissDrag(-300, 70, 0, 0)).toBe(false);
		expect(shouldDismissDrag(150, 150, 0, 0)).toBe(true);
	});

	it("closes on a fling down, not on one up, across or back", () => {
		expect(shouldDismissDrag(0, 20, 0, DRAG_DISMISS_VELOCITY)).toBe(true);
		expect(shouldDismissDrag(10, 20, DRAG_DISMISS_VELOCITY * 0.6, DRAG_DISMISS_VELOCITY)).toBe(true);
		expect(shouldDismissDrag(0, 20, 0, DRAG_DISMISS_VELOCITY / 2)).toBe(false);
		expect(shouldDismissDrag(20, 0, DRAG_DISMISS_VELOCITY * 2, 0)).toBe(false);
		expect(shouldDismissDrag(0, 0, 0, -DRAG_DISMISS_VELOCITY * 2)).toBe(false);
		// Dragged far down, then flicked back up.
		expect(shouldDismissDrag(0, far * 2, 0, -DRAG_DISMISS_VELOCITY)).toBe(false);
	});

	it("shrinks the panel as it goes down, to a limit, and not when pushed up", () => {
		expect(dragShrink(0, 0)).toBe(1);
		expect(dragShrink(0, -300)).toBe(1);
		expect(dragShrink(0, 200)).toBeLessThan(1);
		expect(dragShrink(0, 200)).toBeGreaterThan(dragShrink(0, 400));
		expect(dragShrink(5000, 5000)).toBeCloseTo(0.8);
	});

	it("throws it on along the fling, or along the drag when let go still, and never up", () => {
		const flung = throwTarget(40, 100, 0, 2000);
		expect(flung.x).toBe(40);
		expect(flung.y).toBeGreaterThan(400);
		const still = throwTarget(-120, 120, 0, 0);
		expect(still.y).toBeGreaterThan(300);
		expect(still.x).toBeLessThan(-300);
		const upward = throwTarget(0, 120, 300, -500);
		expect(upward.y).toBeGreaterThanOrEqual(120);
		const across = throwTarget(100, 100, 3000, 200);
		expect(across.x - 100).toBeLessThanOrEqual(across.y - 100);
	});
});
