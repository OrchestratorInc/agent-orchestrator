/**
 * How much wider than it needed the action row must be before "Always allow"
 * unfolds again. Layout widths are fractional and measurements round, so
 * without this margin a row that sits within a pixel of its need would fold
 * and unfold on every resize callback until React gives up.
 */
export const FOLD_SLACK = 2;

/**
 * The width the row needs while it is folded, or null when it is not: fold
 * when the full row wraps (recording what it needed, rounded up), and unfold
 * only once the row is FOLD_SLACK wider than that.
 */
export function nextFoldWidth({
	needed,
	rowWidth,
	wrapped,
	itemWidths,
	gap,
}: {
	needed: number | null;
	rowWidth: number;
	wrapped: boolean;
	itemWidths: number[];
	gap: number;
}): number | null {
	if (needed !== null) return rowWidth >= needed + FOLD_SLACK ? null : needed;
	if (!wrapped || itemWidths.length < 2) return null;
	return Math.ceil(itemWidths.reduce((sum, width) => sum + width, 0) + gap * (itemWidths.length - 1));
}
