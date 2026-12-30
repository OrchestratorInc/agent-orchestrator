import { hexOf } from "../../lib/color";
import type { SheetEngine } from "../../lib/sheet-engine";
import { cellColors, sheetColors } from "../../lib/sheet-colors";
import { cellKey, type SheetTab } from "../../lib/sheet-file";
import { columnLetters } from "../../lib/sheet-formulas";
import { fittedNumber } from "../office/XlsxView";

/** The grid's own sizes, so a card is the top left of what opening it shows. */
const ROW_HEIGHT = 25;
const COLUMN_WIDTH = 90;
const COLUMN_NAMES = 28;
const ROW_NAMES = 30;
const PADDING = 4;
const FONT_SIZE = 13;

/** Where each row or column starts, until they fill `space`. */
function linesIn(space: number, from: number, sizes: ReadonlyMap<number, number>, size: number): number[] {
	const starts = [from];
	while (starts.at(-1)! < space) starts.push(starts.at(-1)! + (sizes.get(starts.length - 1) ?? size));
	return starts;
}

/** The top left of a file's first worksheet in the user's theme, for its card: the grid itself cannot be drawn without its editor. */
export function drawSheet(canvas: HTMLCanvasElement, context: CanvasRenderingContext2D, { tab, engine, width, height }: { tab: SheetTab; engine: SheetEngine; width: number; height: number }) {
	const colors = sheetColors(canvas);
	const family = getComputedStyle(canvas).fontFamily;
	const x = linesIn(width, ROW_NAMES, tab.widths, COLUMN_WIDTH);
	const y = linesIn(height, COLUMN_NAMES, tab.heights, ROW_HEIGHT);
	const fillRect = (color: string, left: number, top: number, w: number, h: number) => {
		context.fillStyle = color;
		context.fillRect(left, top, w, h);
	};
	const line = hexOf(colors.line);
	context.textBaseline = "middle";
	fillRect(hexOf(colors.paper), 0, 0, width, height);
	for (const top of y) fillRect(line, 0, top - 1, width, 1);
	for (const left of x) fillRect(line, left - 1, 0, 1, height);

	for (let row = 0; row < y.length - 1; row += 1) {
		for (let column = 0; column < x.length - 1; column += 1) {
			const { fill } = cellColors(tab.cells.get(cellKey(row, column))?.look?.fill, undefined, colors);
			if (fill) fillRect(fill, x[column]! - 1, y[row]! - 1, x[column + 1]! - x[column]! + 1, y[row + 1]! - y[row]! + 1);
		}
	}
	const textAt = (row: number, column: number) => engine.text(0, row, column);
	for (let row = 0; row < y.length - 1; row += 1) {
		for (let column = 0; column < x.length - 1; column += 1) {
			const text = textAt(row, column);
			if (!text) continue;
			const look = tab.cells.get(cellKey(row, column))?.look;
			const kind = engine.kind(0, row, column);
			context.font = `${look?.italic ? "italic " : ""}${look?.bold ? 700 : 400} ${FONT_SIZE}px ${family}`;
			const own = x[column + 1]! - x[column]!;
			const align = look?.align ?? (kind === "number" ? "right" : kind === "boolean" ? "center" : "left");
			const fits = (value: string) => context.measureText(value).width <= own - PADDING * 2;
			let shown = text.replaceAll("\n", " ");
			let room = own;
			if (kind === "number") shown = fits(shown) ? shown : fittedNumber(shown, engine.format(0, row, column).toLowerCase() === "general", fits);
			else if (align === "left" && !fits(shown)) {
				const needed = context.measureText(shown).width + PADDING * 2;
				for (let next = column + 1; room < needed && next < x.length - 1 && !textAt(row, next); next += 1) room = x[next + 1]! - x[column]!;
			}
			const bottom = y[row + 1]! - ROW_HEIGHT / 2;
			context.save();
			context.beginPath();
			context.rect(x[column]!, y[row]!, room - 1, y[row + 1]! - y[row]! - 1);
			context.clip();
			context.textAlign = align;
			context.fillStyle = cellColors(look?.fill, look?.color, colors).text;
			const at = align === "left" ? x[column]! + PADDING : align === "right" ? x[column + 1]! - PADDING : x[column]! + own / 2;
			context.fillText(shown, at, bottom);
			const wide = context.measureText(shown).width;
			const left = align === "left" ? at : align === "right" ? at - wide : at - wide / 2;
			if (look?.underline) context.fillRect(left, bottom + FONT_SIZE / 2, wide, 1);
			if (look?.strike) context.fillRect(left, bottom, wide, 1);
			context.restore();
		}
	}

	context.font = `500 12px ${family}`;
	context.textAlign = "center";
	const heading = (text: string, left: number, top: number, w: number, h: number) => {
		fillRect(hexOf(colors.header), left, top, w - 1, h - 1);
		context.fillStyle = hexOf(colors.muted);
		context.fillText(text, left + w / 2, top + h / 2);
	};
	heading("", 0, 0, ROW_NAMES, COLUMN_NAMES);
	for (let column = 0; column < x.length - 1; column += 1) heading(columnLetters(column), x[column]!, 0, x[column + 1]! - x[column]!, COLUMN_NAMES);
	for (let row = 0; row < y.length - 1; row += 1) heading(String(row + 1), 0, y[row]!, ROW_NAMES, y[row + 1]! - y[row]!);
}
