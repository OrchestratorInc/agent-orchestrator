import { describe, expect, it } from "vitest";
import { radius } from "../tokens";
import { cameraPanelFrame, PANEL_INSET, PANEL_MAX_HEIGHT_SHARE, pinchedZoom } from "./cameraPanelLayout";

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
