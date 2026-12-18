/** The photos panel's grid: three square columns with a hairline gap, as Photos draws it. */
export const PHOTO_GRID_COLUMNS = 3;
export const PHOTO_GRID_GAP = 2;

/** The side of one square cell, filling `width` across the columns and gaps. */
export function photoGridCell(width: number, columns = PHOTO_GRID_COLUMNS, gap = PHOTO_GRID_GAP): number {
	return Math.max(0, (width - gap * (columns - 1)) / columns);
}

/**
 * Where row `row` of the grid sits, for the list's `getItemLayout`. A list
 * with columns lays out rows, not photos, and asks about each by its row
 * number: counted as a photo number, every row past the first few was placed
 * a third as far down as it is, and a long library scrolled onto rows that
 * were never drawn.
 */
export function photoGridRowLayout(cell: number, row: number, gap = PHOTO_GRID_GAP): { length: number; offset: number; index: number } {
	return { length: cell, offset: (cell + gap) * row, index: row };
}
