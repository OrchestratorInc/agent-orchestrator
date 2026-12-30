import type { SheetView } from "../../hooks/useSheetEditor";
import { cellKey, type CellLook, type SheetTab } from "../../lib/sheet-file";
import { columnLetters, type CellRange } from "../../lib/sheet-formulas";
import { fittedNumber } from "../office/XlsxView";

export const ROW_HEIGHT = 24;
export const HEADER_HEIGHT = 24;
export const HEADER_WIDTH = 48;
export const CELL_PADDING = 6;
export const FONT_SIZE = 13;
const COLUMN_WIDTH = 104;
/** How far left of the view text may start that runs into it. */
const OVERFLOW_COLUMNS = 20;

/** Where each column starts, and where the last one ends. */
export function columnStarts(widths: ReadonlyMap<number, number>, count: number, dragging?: { column: number; width: number } | null): number[] {
	const starts = [0];
	for (let column = 0; column < count; column += 1) starts.push(starts[column]! + (dragging?.column === column ? dragging.width : widths.get(column) ?? COLUMN_WIDTH));
	return starts;
}

/** The last index whose start is at or before `offset`. */
export function indexAt(starts: readonly number[], offset: number): number {
	let low = 0;
	let high = starts.length - 2;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (starts[middle]! <= offset) low = middle;
		else high = middle - 1;
	}
	return low;
}

type SheetPlace = {
	/** The part of the worksheet in view, in CSS pixels. */
	left: number;
	top: number;
	width: number;
	height: number;
	rowCount: number;
	starts: readonly number[];
	index: number;
	tab: SheetTab;
	view: Pick<SheetView, "format" | "kind" | "text">;
	lookAt?: (row: number, column: number) => CellLook | undefined;
};

export type SheetFrame = ReturnType<typeof sheetFrame>;

/** What one drawing of a worksheet needs. The canvas's own style gives the colours and the font. */
export function sheetFrame(canvas: HTMLCanvasElement, context: CanvasRenderingContext2D, place: SheetPlace) {
	const { height, left, rowCount, starts, tab, top, width } = place;
	const css = getComputedStyle(canvas);
	const color = (name: string) => css.getPropertyValue(name).trim();
	return {
		...place,
		accent: color("--sheet-accent"),
		context,
		family: css.fontFamily,
		firstColumn: indexAt(starts, left),
		firstRow: Math.floor(top / ROW_HEIGHT),
		header: color("--sheet-header"),
		headerInk: color("--sheet-header-ink"),
		headerLine: color("--sheet-header-line"),
		ink: color("--sheet-ink"),
		lastColumn: Math.min(starts.length - 2, indexAt(starts, left + width - HEADER_WIDTH)),
		lastRow: Math.min(rowCount - 1, Math.floor((top + height - HEADER_HEIGHT) / ROW_HEIGHT)),
		line: color("--sheet-line"),
		lookAt: place.lookAt ?? ((row: number, column: number) => tab.cells.get(cellKey(row, column))?.look),
		paper: color("--sheet-paper"),
		x: (column: number) => HEADER_WIDTH + starts[column]! - left,
		y: (row: number) => HEADER_HEIGHT + row * ROW_HEIGHT - top,
	};
}

/** Keeps what is drawn next off the row and column names. */
export function clipToCells({ context, height, width }: SheetFrame) {
	context.beginPath();
	context.rect(HEADER_WIDTH, HEADER_HEIGHT, width - HEADER_WIDTH, height - HEADER_HEIGHT);
	context.clip();
}

export function drawCells(frame: SheetFrame) {
	const { context, family, firstColumn, firstRow, height, index, ink, lastColumn, lastRow, line, lookAt, paper, starts, view, width, x, y } = frame;
	const columnCount = starts.length - 1;
	context.textBaseline = "middle";
	context.fillStyle = paper;
	context.fillRect(0, 0, width, height);
	context.save();
	clipToCells(frame);
	for (let row = firstRow; row <= lastRow; row += 1) {
		for (let column = firstColumn; column <= lastColumn; column += 1) {
			const fill = lookAt(row, column)?.fill;
			if (!fill) continue;
			// A colour the canvas cannot read leaves the last one set.
			context.fillStyle = paper;
			context.fillStyle = fill;
			context.fillRect(x(column), y(row), starts[column + 1]! - starts[column]!, ROW_HEIGHT);
		}
	}
	context.fillStyle = line;
	for (let row = firstRow; row <= lastRow; row += 1) context.fillRect(HEADER_WIDTH, y(row + 1) - 1, x(lastColumn + 1) - HEADER_WIDTH, 1);
	for (let column = firstColumn; column <= lastColumn; column += 1) context.fillRect(x(column + 1) - 1, HEADER_HEIGHT, 1, y(lastRow + 1) - HEADER_HEIGHT);

	const textAt = (row: number, column: number) => view.text(index, row, column);
	const drawText = (row: number, column: number) => {
		const text = textAt(row, column);
		if (!text) return;
		const look = lookAt(row, column);
		const kind = view.kind(index, row, column);
		context.font = `${look?.italic ? "italic " : ""}${look?.bold ? 600 : 400} ${FONT_SIZE}px ${family}`;
		const own = starts[column + 1]! - starts[column]!;
		const align = look?.align ?? (kind === "number" ? "right" : kind === "text" ? "left" : "center");
		const fits = (value: string) => context.measureText(value).width <= own - CELL_PADDING * 2;
		let shown = text.replaceAll("\n", " ");
		let room = own;
		if (kind === "number") shown = fits(shown) ? shown : fittedNumber(shown, view.format(index, row, column).toLowerCase() === "general", fits);
		else if (align === "left" && !fits(shown)) {
			const needed = context.measureText(shown).width + CELL_PADDING * 2;
			for (let next = column + 1; room < needed && next < columnCount && !textAt(row, next); next += 1) room = starts[next + 1]! - starts[column]!;
			// Text over empty cells hides the lines between them.
			if (room > own) {
				context.fillStyle = paper;
				for (let next = column; starts[next + 1]! - starts[column]! < Math.min(room, needed); next += 1) if (!lookAt(row, next)?.fill && !lookAt(row, next + 1)?.fill) context.fillRect(x(next + 1) - 1, y(row), 1, ROW_HEIGHT - 1);
			}
		}
		context.save();
		context.beginPath();
		context.rect(x(column), y(row), room - 1, ROW_HEIGHT - 1);
		context.clip();
		context.textAlign = align;
		context.fillStyle = ink;
		if (look?.color) context.fillStyle = look.color;
		context.fillText(shown, align === "left" ? x(column) + CELL_PADDING : align === "right" ? x(column + 1) - CELL_PADDING : x(column) + own / 2, y(row) + ROW_HEIGHT / 2);
		context.restore();
	};
	for (let row = firstRow; row <= lastRow; row += 1) {
		for (let column = firstColumn - 1; column >= Math.max(0, firstColumn - OVERFLOW_COLUMNS); column -= 1) {
			if (!textAt(row, column)) continue;
			drawText(row, column);
			break;
		}
		for (let column = firstColumn; column <= lastColumn; column += 1) drawText(row, column);
	}
	context.restore();
}

/** The column letters and row numbers, darker for those in `picked`. */
export function drawHeadings({ context, family, firstColumn, firstRow, header, headerInk, headerLine, ink, lastColumn, lastRow, starts, x, y }: SheetFrame, picked: CellRange | null) {
	context.font = `400 12px ${family}`;
	context.textAlign = "center";
	const heading = (text: string, x0: number, y0: number, w: number, h: number, dark: boolean) => {
		context.fillStyle = dark ? headerLine : header;
		context.fillRect(x0, y0, w, h);
		context.fillStyle = headerLine;
		context.fillRect(x0 + w - 1, y0, 1, h);
		context.fillRect(x0, y0 + h - 1, w, 1);
		context.fillStyle = dark ? ink : headerInk;
		context.fillText(text, x0 + w / 2, y0 + h / 2);
	};
	for (let column = firstColumn; column <= lastColumn; column += 1) heading(columnLetters(column), x(column), 0, starts[column + 1]! - starts[column]!, HEADER_HEIGHT, picked !== null && column >= picked.left && column <= picked.right);
	for (let row = firstRow; row <= lastRow; row += 1) heading(String(row + 1), 0, y(row), HEADER_WIDTH, ROW_HEIGHT, picked !== null && row >= picked.top && row <= picked.bottom);
	heading("", 0, 0, HEADER_WIDTH, HEADER_HEIGHT, false);
}
