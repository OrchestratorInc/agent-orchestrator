import { describe, expect, it, vi } from "vitest";
import { boundedListTarget, isListNavigationKey, listNavigationTarget, measureVisibleRows, mountLimitForTarget } from "./list-navigation";

describe("listNavigationTarget", () => {
	const move = (key: Parameters<typeof listNavigationTarget>[0], index: number, pageRows = 1) =>
		listNavigationTarget(key, index, 10, pageRows);

	it("moves one row up and down, stopping at the ends", () => {
		expect(move("ArrowDown", 1)).toBe(2);
		expect(move("ArrowUp", 2)).toBe(1);
		expect(move("ArrowUp", 0)).toBe(0);
		expect(move("ArrowDown", 9)).toBe(9);
	});

	it("goes to the first and last rows with Home and End", () => {
		expect(move("Home", 6)).toBe(0);
		expect(move("End", 1)).toBe(9);
	});

	it("pages by whole rows, then to the ends", () => {
		expect(move("PageDown", 1, 4)).toBe(5);
		expect(move("PageDown", 8, 4)).toBe(9);
		expect(move("PageUp", 6, 4)).toBe(2);
		expect(move("PageUp", 2, 4)).toBe(0);
	});

	it("has nowhere to go in an empty list and clamps a stale index", () => {
		expect(listNavigationTarget("ArrowDown", 0, 0, 1)).toBe(-1);
		expect(listNavigationTarget("ArrowUp", 7, 3, 1)).toBe(1);
	});

	it("knows its keys, leaving Left and Right to the search field", () => {
		expect(isListNavigationKey("PageDown")).toBe(true);
		expect(isListNavigationKey("ArrowLeft")).toBe(false);
		expect(isListNavigationKey("Enter")).toBe(false);
	});
});

describe("boundedListTarget", () => {
	it("lets a move mount at most a bounded number of items past those mounted", () => {
		// End in 5,000 items with 24 mounted stops on the 120th, not the 5,000th.
		expect(boundedListTarget(4999, 24, 96)).toBe(119);
		// Pressing End again goes on from the larger window.
		expect(boundedListTarget(4999, 144, 96)).toBe(239);
		// Within the bound, the move is unchanged.
		expect(boundedListTarget(30, 24, 96)).toBe(30);
		expect(boundedListTarget(-1, 24, 96)).toBe(-1);
	});
});

describe("mountLimitForTarget", () => {
	it("keeps the page past the target inside the per-press budget", () => {
		// End from 24 mounted: target 119 fills the 96-row budget exactly; no page past it.
		expect(mountLimitForTarget(boundedListTarget(4999, 24, 96), 24, 24, 96)).toBe(120);
		// Room left in the budget: the target and a page past it.
		expect(mountLimitForTarget(30, 24, 24, 96)).toBe(55);
		// Part of a page fits.
		expect(mountLimitForTarget(100, 24, 24, 96)).toBe(120);
		// The target itself is always mounted.
		expect(mountLimitForTarget(200, 24, 24, 96)).toBe(201);
	});
});

describe("measureVisibleRows", () => {
	const listOf = (heights: number[]) => {
		const list = document.createElement("div");
		let top = 0;
		for (const height of heights) {
			const item = document.createElement("div");
			vi.spyOn(item, "getBoundingClientRect").mockReturnValue({ top, bottom: top + height } as DOMRect);
			list.append(item);
			top += height;
		}
		return list;
	};
	const viewportOf = (height: number) => {
		const viewport = document.createElement("div");
		Object.defineProperty(viewport, "clientHeight", { value: height });
		return viewport;
	};

	it("counts the whole rows that fit from the current row, by their positions", () => {
		const list = listOf([190, 190, 30, 30]);
		// From the first row only it fits; the average height would say two.
		expect(measureVisibleRows(viewportOf(250), list, 0)).toBe(1);
		// From the second row: 190 + 30 + 30 fill the 250 px exactly.
		expect(measureVisibleRows(viewportOf(250), list, 1)).toBe(3);
	});

	it("counts the rows above for PageUp", () => {
		const list = listOf([30, 30, 30, 30]);
		expect(measureVisibleRows(viewportOf(100), list, 3, -1)).toBe(3);
		expect(measureVisibleRows(viewportOf(100), list, 3, 1)).toBe(1);
	});

	it("measures one row without a viewport, items or layout", () => {
		const list = document.createElement("div");
		expect(measureVisibleRows(null, list, 0)).toBe(1);
		expect(measureVisibleRows(viewportOf(100), list, 0)).toBe(1);
		list.append(document.createElement("div"), document.createElement("div"));
		// jsdom lays nothing out: every rect is zero.
		expect(measureVisibleRows(viewportOf(100), list, 0)).toBe(1);
	});
});
