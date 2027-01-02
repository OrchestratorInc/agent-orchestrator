const USUAL_PANE_EM = 90;
const CHAR_EM = 0.52;
const CELL_PADDING_EM = 1.35;
const SORT_ICON_EM = 1.8;
const MAX_COLUMN_EM = 42;
const LINE_PX = 16;
const ROW_CHROME_PX = 17;
const WORD = /[^\s\u2e80-\uffff]+/g;

export type ColumnWidths = { min: string; cells: string[]; lineChars: number[] };

function textEm(text: string): number {
	const wide = text.match(/[\u2e80-\uffff]/g)?.length ?? 0;
	const medium = text.match(/[0-9A-Zmw]/g)?.length ?? 0;
	return text.length * CHAR_EM + medium * 0.12 + wide * 0.48;
}

/** The browser's own column rule, worked out from the text: rows that are not drawn cannot size a column. */
export function columnWidths(header: readonly string[], rows: readonly string[][]): ColumnWidths {
	const columns = header.map((label, column) => {
		let word = "";
		let text = "";
		for (const row of rows) {
			const cell = row[column]!;
			if (cell.length > text.length) text = cell;
			if (cell.length > word.length) for (const part of cell.match(WORD) ?? []) if (part.length > word.length) word = part;
		}
		const size = (cell: string) => Math.min(MAX_COLUMN_EM, Math.max(textEm(label) + SORT_ICON_EM, textEm(cell)) + CELL_PADDING_EM);
		return { min: size(word), max: size(text) };
	});
	const min = columns.reduce((sum, column) => sum + column.min, 0);
	const max = columns.reduce((sum, column) => sum + column.max, 0);
	const shares = columns.map((column) => ({ ...column, grow: (column.max - column.min) / (max - min || 1), spare: column.max / max }));
	const room = Math.min(Math.max(0, USUAL_PANE_EM - min), max - min);
	return {
		min: `${min}em`,
		cells: shares.map((column) => `calc(${column.min}em + clamp(0em, 100cqw - ${min}em, ${max - min}em) * ${column.grow} + max(0em, 100cqw - ${max}em) * ${column.spare})`),
		lineChars: shares.map((column) => (column.min + room * column.grow - CELL_PADDING_EM) / CHAR_EM),
	};
}

/** Stands in for rows' height until they are drawn, so the scrollbar starts out close. */
export function estimatedRowsHeight(rows: readonly string[][], lineChars: readonly number[]): number {
	return rows.reduce((total, row) => {
		const lines = row.reduce((most, cell, column) => Math.max(most, Math.ceil(cell.length / lineChars[column]!)), 1);
		return total + ROW_CHROME_PX + lines * LINE_PX;
	}, 0);
}
