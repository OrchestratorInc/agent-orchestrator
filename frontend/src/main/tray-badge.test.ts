// @vitest-environment node
import { describe, expect, it, vi } from "vitest";

type Rep = { scaleFactor: number; width: number; height: number; buffer: Buffer };

const { createEmpty } = vi.hoisted(() => ({
	createEmpty: () => {
		const reps: Rep[] = [];
		let isTemplate = false;
		return {
			reps,
			get isTemplate() {
				return isTemplate;
			},
			addRepresentation(rep: Rep) {
				reps.push(rep);
			},
			setTemplateImage(value: boolean) {
				isTemplate = value;
			},
		};
	},
}));

vi.mock("electron", () => ({
	nativeImage: { createEmpty },
}));

import { buildTrayIconWithLabel } from "./tray-badge";

function fakeBaseIcon(width = 20, height = 20) {
	return {
		getSize: () => ({ width, height }),
		toBitmap: ({ scaleFactor }: { scaleFactor: number }) => Buffer.alloc(width * scaleFactor * height * scaleFactor * 4),
	} as unknown as Electron.NativeImage;
}

describe("buildTrayIconWithLabel", () => {
	it("returns the base icon unchanged when label is empty", () => {
		const base = fakeBaseIcon();
		expect(buildTrayIconWithLabel(base, "")).toBe(base);
	});

	it("composites digits into 1x and 2x template representations aligned vertically with the icon", () => {
		const base = fakeBaseIcon(20, 20);
		const result = buildTrayIconWithLabel(base, "12") as unknown as { reps: Rep[]; isTemplate: boolean };
		expect(result).not.toBe(base);
		expect(result.isTemplate).toBe(true);
		expect(result.reps).toHaveLength(2);

		const rep1x = result.reps.find((r) => r.scaleFactor === 1)!;
		const rep2x = result.reps.find((r) => r.scaleFactor === 2)!;
		expect(rep1x.height).toBe(20);
		expect(rep2x.height).toBe(40);
		expect(rep1x.width).toBeGreaterThan(20);
		expect(rep2x.width).toBe(rep1x.width * 2);

		// Verify @2x digits have non-zero alpha shifted down slightly (y = 12..32) and offset by the 2pt (4px) gap.
		let minY = rep2x.height;
		let maxY = -1;
		for (let y = 0; y < rep2x.height; y++) {
			for (let x = 44; x < rep2x.width; x++) {
				const idx = (y * rep2x.width + x) * 4;
				const a = rep2x.buffer[idx + 3];
				if (a > 0) {
					expect(rep2x.buffer[idx]).toBe(0);
					expect(rep2x.buffer[idx + 1]).toBe(0);
					expect(rep2x.buffer[idx + 2]).toBe(0);
					minY = Math.min(minY, y);
					maxY = Math.max(maxY, y);
				}
			}
		}
		expect(maxY).toBeGreaterThanOrEqual(minY);
		expect(minY).toBeGreaterThanOrEqual(12);
		expect(maxY).toBeLessThanOrEqual(32);
	});
});
