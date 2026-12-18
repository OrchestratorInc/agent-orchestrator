import { describe, expect, it } from "vitest";
import { radius } from "../tokens";
import { cameraPanelFrame, cameraPanelRest, DRAG_DISMISS_DISTANCE, DRAG_DISMISS_VELOCITY, dragShrink, PANEL_INSET, PANEL_MAX_HEIGHT_SHARE, pinchedZoom, shouldDismissDrag, throwTarget } from "./cameraPanelLayout";

describe("cameraPanelFrame", () => {
	it("spans a phone's width less the insets at the photo's 3:4", () => {
		const frame = cameraPanelFrame({ width: 440, height: 956 }, true);
		expect(frame.width).toBe(440 - PANEL_INSET * 2);
		expect(frame.height).toBe(Math.round(((440 - PANEL_INSET * 2) * 4) / 3));
	});

	it("keeps the page in view above it on a short or wide screen", () => {
		const frame = cameraPanelFrame({ width: 1024, height: 1366 }, true);
		expect(frame.height).toBe(Math.round(1366 * PANEL_MAX_HEIGHT_SHARE));
		expect(frame.width).toBe(Math.round((frame.height * 3) / 4));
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
	it("centres the panel above the foot, clearing the system bar only on a square-cornered screen", () => {
		const rounded = cameraPanelFrame({ width: 440, height: 956 }, true);
		expect(cameraPanelRest(rounded, { width: 440, height: 956 }, 34)).toEqual({ x: PANEL_INSET, y: 956 - PANEL_INSET - rounded.height, width: rounded.width, height: rounded.height, corner: rounded.corner });
		const square = cameraPanelFrame({ width: 412, height: 915 }, false);
		expect(cameraPanelRest(square, { width: 412, height: 915 }, 24).y).toBe(915 - PANEL_INSET - 24 - square.height);
	});
});

describe("dragging the panel away", () => {
	it("closes once dragged far enough in any direction", () => {
		for (const [x, y] of [[0, 1], [0, -1], [1, 0], [-1, 0], [0.7, 0.7]]) {
			expect(shouldDismissDrag(x * DRAG_DISMISS_DISTANCE * 1.05, y * DRAG_DISMISS_DISTANCE * 1.05, 0, 0)).toBe(true);
			expect(shouldDismissDrag(x * DRAG_DISMISS_DISTANCE * 0.5, y * DRAG_DISMISS_DISTANCE * 0.5, 0, 0)).toBe(false);
		}
	});

	it("closes on a fling away from where it rests, not on one back towards it", () => {
		expect(shouldDismissDrag(20, 0, DRAG_DISMISS_VELOCITY, 0)).toBe(true);
		expect(shouldDismissDrag(20, 0, -DRAG_DISMISS_VELOCITY, 0)).toBe(false);
		expect(shouldDismissDrag(20, 0, DRAG_DISMISS_VELOCITY / 2, 0)).toBe(false);
	});

	it("shrinks the panel as it goes, to a limit", () => {
		expect(dragShrink(0, 0)).toBe(1);
		expect(dragShrink(0, 200)).toBeLessThan(1);
		expect(dragShrink(0, 200)).toBeGreaterThan(dragShrink(0, 400));
		expect(dragShrink(5000, 5000)).toBeCloseTo(0.8);
	});

	it("throws it on along the fling, or along the drag when let go still", () => {
		const flung = throwTarget(40, 0, 0, 2000);
		expect(flung.x).toBe(40);
		expect(flung.y).toBeGreaterThan(300);
		const still = throwTarget(-120, 0, 0, 0);
		expect(still.y).toBe(0);
		expect(still.x).toBeLessThan(-400);
	});
});
