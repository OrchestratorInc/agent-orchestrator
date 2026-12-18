import { describe, expect, it } from "vitest";
import { photoGridCell, photoGridRowLayout, PHOTO_GRID_GAP } from "./photoGridLayout";

describe("photoGridCell", () => {
	it("fills the width across three columns and their gaps", () => {
		expect(photoGridCell(400)).toBe(132);
	});
});

describe("photoGridRowLayout", () => {
	it("places a row by its row number, one cell and gap below the last", () => {
		expect(photoGridRowLayout(132, 0)).toEqual({ length: 132, offset: 0, index: 0 });
		expect(photoGridRowLayout(132, 1)).toEqual({ length: 132, offset: 132 + PHOTO_GRID_GAP, index: 1 });
		// Row 30 is 30 rows down, not 10: the list asks by row, not by photo.
		expect(photoGridRowLayout(132, 30).offset).toBe(30 * (132 + PHOTO_GRID_GAP));
	});
});
