import { describe, expect, it } from "vitest";
import { backdropOpacity, boundTranslation, maxTranslation, pageAfterDrag, shouldDismiss, zoomTranslation } from "./imageZoom";

describe("image zoom", () => {
	// A point drawn at `focal` sits at (focal - translate) / scale in the image;
	// after the zoom it has to be drawn at `focal` again.
	it("keeps the point under the fingers still while it scales", () => {
		const scale = 1.5;
		const translate = 40;
		const focal = 120;
		const factor = 2;
		const point = (focal - translate) / scale;
		const next = zoomTranslation(translate, focal, factor);
		expect(next + point * scale * factor).toBeCloseTo(focal);
	});

	it("moves on one image after a long drag or a flick, never past the ends", () => {
		expect(pageAfterDrag(1, 3, -200, 0, 400)).toBe(2);
		expect(pageAfterDrag(1, 3, 200, 0, 400)).toBe(0);
		expect(pageAfterDrag(1, 3, -100, 0, 400)).toBe(1);
		expect(pageAfterDrag(1, 3, -60, -900, 400)).toBe(2);
		// Flicked back before letting go.
		expect(pageAfterDrag(1, 3, -200, 900, 400)).toBe(1);
		expect(pageAfterDrag(2, 3, -300, -900, 400)).toBe(2);
		expect(pageAfterDrag(0, 3, 300, 900, 400)).toBe(0);
	});

	it("lets the zoomed image slide only until an edge would come away", () => {
		expect(maxTranslation(400, 1)).toBe(0);
		expect(maxTranslation(400, 2)).toBe(200);
		expect(boundTranslation(350, 400, 2)).toBe(200);
		expect(boundTranslation(-350, 400, 2)).toBe(-200);
		expect(boundTranslation(50, 400, 1)).toBe(0);
	});

	it("closes on a long enough drag or a flick, either way", () => {
		expect(shouldDismiss(60, 200)).toBe(false);
		expect(shouldDismiss(160, 0)).toBe(true);
		expect(shouldDismiss(-160, 0)).toBe(true);
		expect(shouldDismiss(20, 1500)).toBe(true);
	});

	it("thins the backdrop as the image is dragged away, never to nothing", () => {
		expect(backdropOpacity(0, 800)).toBe(1);
		expect(backdropOpacity(240, 800)).toBeCloseTo(0.5);
		expect(backdropOpacity(-2000, 800)).toBe(0.2);
	});
});
