/** The photos panel's grid: three square columns with a hairline gap, as Photos draws it. */
export const PHOTO_GRID_COLUMNS = 3;
export const PHOTO_GRID_GAP = 2;

/** The side of one square cell, filling `width` across the columns and gaps. */
export function photoGridCell(width: number, columns = PHOTO_GRID_COLUMNS, gap = PHOTO_GRID_GAP): number {
	return Math.max(0, (width - gap * (columns - 1)) / columns);
}
