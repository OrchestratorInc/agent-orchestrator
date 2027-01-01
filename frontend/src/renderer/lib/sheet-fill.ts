import { cellKey, cleanInput, type SheetCell, type SheetTab } from "./sheet-file";
import { isFormula, shiftFormula, type CellAt, type CellRange } from "./sheet-formulas";

export type CellWrite = CellAt & { after: SheetCell | undefined };

const NUMBER = /^-?(?:\d+\.?\d*|\.\d+)$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

const dayOf = (input: string) => {
	const match = DATE.exec(input);
	const day = match ? Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) : Number.NaN;
	return Number.isFinite(day) && new Date(day).toISOString().startsWith(input) ? day / DAY_MS : null;
};

/** The value `n` steps past the end of an even run of numbers or days, or null when the inputs are not one. */
function continueSeries(inputs: readonly string[], back: boolean): ((n: number) => string) | null {
	const days = inputs.map(dayOf);
	if (days.every((day): day is number => day !== null)) {
		const step = days.length > 1 ? days[1]! - days[0]! : back ? -1 : 1;
		if (!days.every((day, i) => i === 0 || day - days[i - 1]! === step)) return null;
		return (n) => new Date((days.at(-1)! + step * n) * DAY_MS).toISOString().slice(0, 10);
	}
	if (inputs.length < 2 || !inputs.every((input) => NUMBER.test(input))) return null;
	const numbers = inputs.map(Number);
	const step = numbers[1]! - numbers[0]!;
	if (!numbers.every((value, i) => i === 0 || Math.abs(value - numbers[i - 1]! - step) < 1e-9)) return null;
	const digits = Math.max(...inputs.map((input) => /\.(\d+)$/.exec(input)?.[1]!.length ?? 0));
	return (n) => (numbers.at(-1)! + step * n).toFixed(Math.min(digits, 100));
}

const shifted = (cell: SheetCell | undefined, rows: number, columns: number): SheetCell | undefined =>
	cell && isFormula(cell.input) ? { ...cell, input: shiftFormula(cell.input, rows, columns) } : cell;

/** What dragging the fill handle writes: `to` is `from` grown on one side. With `copy`, no series goes on. */
export function fillCells(tab: SheetTab, from: CellRange, to: CellRange, copy = false): CellWrite[] {
	const writes: CellWrite[] = [];
	const down = to.top < from.top || to.bottom > from.bottom;
	const back = to.top < from.top || to.left < from.left;
	const first = down ? from.top : from.left;
	const last = down ? from.bottom : from.right;
	const size = last - first + 1;
	const count = down ? (back ? from.top - to.top : to.bottom - from.bottom) : back ? from.left - to.left : to.right - from.right;
	for (let lane = down ? from.left : from.top; lane <= (down ? from.right : from.bottom); lane += 1) {
		const cellAt = (at: number) => tab.cells.get(down ? cellKey(at, lane) : cellKey(lane, at));
		const inputs = Array.from({ length: size }, (_, i) => cellAt(back ? last - i : first + i)?.input ?? "");
		const series = copy ? null : continueSeries(inputs, back);
		for (let n = 1; n <= count; n += 1) {
			const target = back ? first - n : last + n;
			const source = back ? last - ((n - 1) % size) : first + ((n - 1) % size);
			const cell = shifted(cellAt(source), down ? target - source : 0, down ? 0 : target - source);
			const after = series && cell ? { ...cell, input: series(n) } : cell;
			writes.push(down ? { row: target, column: lane, after } : { row: lane, column: target, after });
		}
	}
	return writes;
}

/** Cells copied inside the app, with the text the clipboard was given for them. */
export type SheetClip = { tab: string; range: CellRange; cells: (SheetCell | undefined)[][]; from: SheetTab; cut: boolean; text: string };

const heightOf = ({ top, bottom }: CellRange) => bottom - top + 1;
const widthOf = ({ left, right }: CellRange) => right - left + 1;

/** Where a block of this size goes: over the whole selection when it fits a whole number of times, else once. */
export function pasteRange(selected: CellRange, rows: number, columns: number): CellRange {
	const repeats = heightOf(selected) % rows === 0 && widthOf(selected) % columns === 0;
	return repeats ? selected : { top: selected.top, left: selected.left, bottom: selected.top + rows - 1, right: selected.left + columns - 1 };
}

export function pasteClip(clip: SheetClip, to: CellRange): CellWrite[] {
	const writes: CellWrite[] = [];
	for (let row = to.top; row <= to.bottom; row += 1) {
		for (let column = to.left; column <= to.right; column += 1) {
			const fromRow = (row - to.top) % heightOf(clip.range);
			const fromColumn = (column - to.left) % widthOf(clip.range);
			writes.push({ row, column, after: shifted(clip.cells[fromRow]?.[fromColumn], row - clip.range.top - fromRow, column - clip.range.left - fromColumn) });
		}
	}
	return writes;
}

const quotedField = (text: string) => /[\t\n"]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;

export function writeTsv(rows: readonly (readonly string[])[]): string {
	const text = rows.map((row) => row.map(quotedField).join("\t")).join("\n");
	// A reader takes one line break at the end for the last row's own, not for a blank row.
	return text.endsWith("\n") ? `${text}\n` : text;
}

/** Copied cells from another app: tabs between cells, lines between rows, a cell holding either in quotes. */
export function readTsv(text: string): string[][] {
	const source = cleanInput(text).replace(/\n$/, "");
	const rows: string[][] = [[]];
	let at = 0;
	for (;;) {
		let field = "";
		const quoted = source[at] === '"' ? /^"((?:[^"]|"")*)"(?=[\t\n]|$)/.exec(source.slice(at)) : null;
		if (quoted) {
			field = quoted[1]!.replaceAll('""', '"');
			at += quoted[0].length;
		} else {
			const start = at;
			while (at < source.length && source[at] !== "\t" && source[at] !== "\n") at += 1;
			field = source.slice(start, at);
		}
		rows.at(-1)!.push(field);
		if (at >= source.length) return rows;
		if (source[at] === "\n") rows.push([]);
		at += 1;
	}
}
