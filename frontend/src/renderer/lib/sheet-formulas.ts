export const MAX_ROWS = 1_048_576;
export const MAX_COLUMNS = 16_384;

export type CellAt = { row: number; column: number };
/** Rows and columns from 0, both ends included. */
export type CellRange = { top: number; left: number; bottom: number; right: number };

type Corner = { column: number | null; row: number | null; fixedColumn: boolean; fixedRow: boolean };
type Reference = { sheet: string | null; from: Corner; to: Corner | null };

const CELL = "\\$?[A-Za-z]{1,3}\\$?[1-9]\\d{0,6}";
const COLUMN = "\\$?[A-Za-z]{1,3}";
const ROW = "\\$?[1-9]\\d{0,6}";
/** A quoted text, a reference (its sheet, then its cells), a name or a number: whatever is not a reference is skipped whole. */
const TOKEN = new RegExp(
	`"(?:[^"]|"")*"|(?:('(?:[^']|'')+'|[\\p{L}_][\\p{L}\\d_.]*)!)?(${CELL}(?::${CELL})?|${COLUMN}:${COLUMN}|${ROW}:${ROW})(?![\\p{L}\\d_.(!])|[\\p{L}_\\\\][\\p{L}\\d_.]*|\\d+(?:\\.\\d*)?(?:[eE][+-]?\\d+)?`,
	"gu",
);
const CORNER = /^(\$?)([A-Za-z]{1,3})?(\$?)([1-9]\d*)?$/;

export function columnLetters(index: number): string {
	let name = "";
	for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + ((rest - 1) % 26)) + name;
	return name;
}

function columnIndex(letters: string): number {
	let index = 0;
	for (const letter of letters.toUpperCase()) index = index * 26 + letter.charCodeAt(0) - 64;
	return index - 1;
}

export const cellName = ({ row, column }: CellAt) => `${columnLetters(column)}${row + 1}`;

export function rangeName({ top, left, bottom, right }: CellRange): string {
	const from = cellName({ row: top, column: left });
	return top === bottom && left === right ? from : `${from}:${cellName({ row: bottom, column: right })}`;
}

/** A cell or block as a person types it, such as `B4` or `A1:C9`; null when it is neither. */
export function readRange(text: string): CellRange | null {
	const ends = text.trim().toUpperCase().split(":").map((end) => /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/.exec(end));
	const cells = ends.map((end) => end && { row: Number(end[2]) - 1, column: columnIndex(end[1]!) });
	const [from, to = from] = cells;
	if (!from || !to || cells.length > 2 || cells.some((cell) => !cell || cell.row >= MAX_ROWS || cell.column >= MAX_COLUMNS)) return null;
	return { top: Math.min(from.row, to.row), left: Math.min(from.column, to.column), bottom: Math.max(from.row, to.row), right: Math.max(from.column, to.column) };
}

const unquoted = (sheet: string) => sheet.startsWith("'") ? sheet.slice(1, -1).replaceAll("''", "'") : sheet;

/** A sheet's name as a formula writes it before the `!`. */
function quoted(sheet: string): string {
	return /^[\p{L}_][\p{L}\d_]*$/u.test(sheet) && !/^[A-Za-z]{1,3}\d+$/.test(sheet) ? sheet : `'${sheet.replaceAll("'", "''")}'`;
}

function readCorner(text: string): Corner | null {
	const match = CORNER.exec(text);
	if (!match) return null;
	const [, first, letters, second, digits] = match;
	const column = letters ? columnIndex(letters) : null;
	const row = digits ? Number(digits) - 1 : null;
	if ((column !== null && column >= MAX_COLUMNS) || (row !== null && row >= MAX_ROWS)) return null;
	return { column, row, fixedColumn: letters !== undefined && first === "$", fixedRow: letters === undefined ? first === "$" : second === "$" };
}

function readReference(sheet: string | undefined, cells: string): Reference | null {
	const [first, second] = cells.split(":");
	const from = readCorner(first!);
	const to = second === undefined ? null : readCorner(second);
	if (!from || (second !== undefined && !to)) return null;
	return { sheet: sheet === undefined ? null : unquoted(sheet), from, to };
}

const writeCorner = ({ column, row, fixedColumn, fixedRow }: Corner) =>
	`${column === null ? "" : `${fixedColumn ? "$" : ""}${columnLetters(column)}`}${row === null ? "" : `${fixedRow ? "$" : ""}${row + 1}`}`;

const writeReference = ({ sheet, from, to }: Reference) =>
	`${sheet === null ? "" : `${quoted(sheet)}!`}${writeCorner(from)}${to ? `:${writeCorner(to)}` : ""}`;

/** The formula with each reference replaced by what `change` makes of it: null leaves it as it was typed. */
function mapReferences(formula: string, change: (reference: Reference) => string | null): string {
	return formula.replace(TOKEN, (token: string, sheet: string | undefined, cells: string | undefined) => {
		const reference = cells === undefined ? null : readReference(sheet, cells);
		return (reference && change(reference)) ?? token;
	});
}

export const isFormula = (input: string) => input.length > 1 && input.startsWith("=");

/** The formula as it reads copied `rows` down and `columns` right: `$` parts stay. */
export function shiftFormula(formula: string, rows: number, columns: number): string {
	if (!rows && !columns) return formula;
	const move = (corner: Corner): Corner | null => {
		const column = corner.column === null || corner.fixedColumn ? corner.column : corner.column + columns;
		const row = corner.row === null || corner.fixedRow ? corner.row : corner.row + rows;
		if ((column !== null && (column < 0 || column >= MAX_COLUMNS)) || (row !== null && (row < 0 || row >= MAX_ROWS))) return null;
		return { ...corner, column, row };
	};
	return mapReferences(formula, (reference) => {
		const from = move(reference.from);
		const to = reference.to && move(reference.to);
		return !from || (reference.to && !to) ? "#REF!" : writeReference({ ...reference, from, to });
	});
}

/** Cells cut from `range` on one sheet and put with their first cell at `to` on another, or the same one. */
export type CellMove = { sheet: string; range: CellRange; toSheet: string; to: CellAt };

/**
 * A formula after a move: what pointed at the moved cells points at them where
 * they are now. `home` is the sheet the formula stands on, `newHome` where it
 * stands after the move, which differs only when the formula itself moved.
 */
export function followMove(formula: string, home: string, newHome: string, { sheet, range, toSheet, to }: CellMove): string {
	const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
	const inside = ({ column, row }: Corner) => column !== null && row !== null && row >= range.top && row <= range.bottom && column >= range.left && column <= range.right;
	const move = (corner: Corner): Corner => ({ ...corner, column: corner.column! - range.left + to.column, row: corner.row! - range.top + to.row });
	return mapReferences(formula, (reference) => {
		const target = reference.sheet ?? home;
		const moved = same(target, sheet) && inside(reference.from) && (!reference.to || inside(reference.to));
		if (!moved && (reference.sheet !== null || same(home, newHome))) return null;
		const next = moved ? toSheet : target;
		return writeReference({
			sheet: reference.sheet !== null || !same(next, newHome) ? next : null,
			from: moved ? move(reference.from) : reference.from,
			to: moved && reference.to ? move(reference.to) : reference.to,
		});
	});
}

/** A formula as it is kept: brackets left open at its end are closed. */
export function closeFormula(text: string): string {
	if (!isFormula(text)) return text;
	const bare = text.replace(/"(?:[^"]|"")*"|'(?:[^']|'')*'/g, "");
	const open = bare.split("(").length - bare.split(")").length;
	return open > 0 && !bare.includes('"') ? text + ")".repeat(open) : text;
}
