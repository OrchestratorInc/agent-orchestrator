import { describe, expect, it } from "vitest";
import { photoFlight } from "./photoFlight";

// A 3:4 panel resting low in the window, and an 80 pt square tile in the composer.
const box = { x: 21, y: 300, width: 360, height: 480, corner: 40 };
const tile = { x: 24, y: 700, width: 80, height: 80, corner: 16 };
const centre = (rect: { x: number; y: number; width: number; height: number }) => ({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });

describe("photoFlight", () => {
	it("lands the box's middle square exactly on the tile, with the tile's corners", () => {
		const flight = photoFlight(box, tile, { width: 3024, height: 4032 });
		// Only the long side is cropped, the same on each end.
		expect(flight.cropX).toBe(0);
		expect(flight.cropY).toBe(60);
		const square = box.width - flight.cropX * 2;
		expect(square).toBe(box.height - flight.cropY * 2);
		expect(square * flight.scale).toBeCloseTo(tile.width);
		expect(flight.corner * flight.scale).toBeCloseTo(tile.corner);
		expect(centre(box).x + flight.x).toBeCloseTo(centre(tile).x);
		expect(centre(box).y + flight.y).toBeCloseTo(centre(tile).y);
	});

	it("keeps a photo the box's shape as it is, and shrinks a wider one to fill the square as the tile does", () => {
		expect(photoFlight(box, tile, { width: 3024, height: 4032 }).imageScale).toBeCloseTo(1);
		// A landscape photo covers the panel by its height; the tile, by the square's.
		const wide = photoFlight(box, tile, { width: 4032, height: 3024 });
		expect(wide.imageScale).toBeCloseTo(360 / 480);
		expect(photoFlight(box, tile, null).imageScale).toBe(1);
	});

	it("crops the sides instead when the box is wider than the tile", () => {
		const flight = photoFlight({ ...box, width: 600, height: 400 }, tile, null);
		expect(flight.cropX).toBe(100);
		expect(flight.cropY).toBe(0);
	});
});
