import { describe, expect, it } from "vitest";
import { imageDecodeMultiplier, LARGE_IMAGE_PREVIEW_BYTES, MAX_DECODED_IMAGE_BYTES, previewDecodesAtViewSize } from "./imageDecode";

/** Android refuses to draw a bitmap larger than this, and the app closes. */
const ANDROID_DRAW_LIMIT = 100 * 1024 * 1024;

describe("imageDecodeMultiplier", () => {
	it("decodes an ordinary screenshot at the size it is drawn", () => {
		// A phone screenshot at a 412-point-wide screen, 2.625× density.
		expect(imageDecodeMultiplier(380, 650, 2.625)).toBe(1);
	});

	it("shrinks a very long screenshot drawn at the screen's width under the limit", () => {
		const width = 380, height = 380 * (28000 / 1290), ratio = 2.625;
		const multiplier = imageDecodeMultiplier(width, height, ratio);
		expect(multiplier).toBeLessThan(1);
		const asked = width * ratio * multiplier * height * ratio * multiplier * 4;
		expect(asked).toBeLessThanOrEqual(MAX_DECODED_IMAGE_BYTES * 1.0001);
	});

	it("keeps even the decoder's power-of-two rounding (up to 4× the asked area) under Android's draw limit", () => {
		expect(MAX_DECODED_IMAGE_BYTES * 4).toBeLessThan(ANDROID_DRAW_LIMIT);
	});

	it("is 1 before the image has a size", () => {
		expect(imageDecodeMultiplier(0, 0, 3)).toBe(1);
	});
});

describe("previewDecodesAtViewSize", () => {
	it("decodes a large screenshot's preview at the preview's size", () => {
		expect(previewDecodesAtViewSize(97 << 20)).toBe(true);
	});

	it("decodes an ordinary image whole, so a cropped preview stays sharp", () => {
		expect(previewDecodesAtViewSize(LARGE_IMAGE_PREVIEW_BYTES)).toBe(false);
		expect(previewDecodesAtViewSize(500 << 10)).toBe(false);
	});
});
