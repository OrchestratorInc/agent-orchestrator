import { describe, expect, it } from "vitest";
import { FOLD_SLACK, nextFoldWidth } from "./approval-fold";

// A row whose full contents need 375.6px: it wraps below that. Items measure
// 88.4 + 191.2 + 84 = 363.6 with two 6px gaps.
const ITEMS = [88.4, 191.2, 84];
const GAP = 6;
const TRUE_NEED = 375.6;

/** Runs the fold decision as the ResizeObserver would, until it settles. */
function settle(width: number, measure: (w: number) => number = (w) => w) {
	let needed: number | null = null;
	const states: Array<number | null> = [];
	for (let step = 0; step < 50; step += 1) {
		const folded = needed !== null;
		// Folded, the row holds two items and never wraps; unfolded it wraps below the true need.
		const wrapped = !folded && width < TRUE_NEED;
		const next = nextFoldWidth({ needed, rowWidth: width, wrapped, itemWidths: ITEMS.map(measure), gap: GAP });
		states.push(next);
		if (next === needed) return { needed, changes: states.filter((s, i) => i > 0 && s !== states[i - 1]).length };
		needed = next;
	}
	throw new Error(`no settled state at ${width}px: ${states.slice(0, 8).join(",")}`);
}

describe("nextFoldWidth", () => {
	it("folds when the row wraps and records the width it needed, rounded up", () => {
		expect(nextFoldWidth({ needed: null, rowWidth: 360, wrapped: true, itemWidths: ITEMS, gap: GAP })).toBe(376);
	});

	it("stays folded until the row is wider than it needed by the slack", () => {
		expect(nextFoldWidth({ needed: 376, rowWidth: 376 + FOLD_SLACK - 1, wrapped: false, itemWidths: ITEMS, gap: GAP })).toBe(376);
		expect(nextFoldWidth({ needed: 376, rowWidth: 376 + FOLD_SLACK, wrapped: false, itemWidths: ITEMS, gap: GAP })).toBeNull();
	});

	it("never loops in the band around the row's fractional width", () => {
		// The old measure rounded widths down (offsetWidth); it must still settle.
		for (const measure of [(w: number) => w, Math.floor]) {
			for (let width = 370; width <= 382; width += 0.25) {
				const { needed, changes } = settle(width, measure);
				expect(changes).toBeLessThanOrEqual(1);
				// Settled on one line: folded below the need, unfolded well above it.
				if (width < TRUE_NEED) expect(needed).not.toBeNull();
				if (width >= Math.ceil(TRUE_NEED) + FOLD_SLACK) expect(nextFoldWidth({ needed, rowWidth: width, wrapped: false, itemWidths: ITEMS, gap: GAP })).toBeNull();
			}
		}
	});
});
