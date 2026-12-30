import { forwardRef, useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import type { SheetView } from "../../hooks/useSheetEditor";
import { cellKey, type CellLook, type SheetTab } from "../../lib/sheet-file";
import { cellName, columnLetters, MAX_COLUMNS, MAX_ROWS, type CellAt, type CellRange } from "../../lib/sheet-formulas";
import { isMacPlatform } from "../../lib/platform";
import { cn } from "../../lib/utils";
import { fittedNumber } from "../office/XlsxView";

const ROW_HEIGHT = 24;
const HEADER_HEIGHT = 24;
const HEADER_WIDTH = 48;
const COLUMN_WIDTH = 104;
const MIN_COLUMN_WIDTH = 24;
const MAX_COLUMN_WIDTH = 800;
const CELL_PADDING = 6;
const FONT_SIZE = 13;
/** Empty rows and columns shown past the last one in use. */
const SPARE_ROWS = 100;
const SPARE_COLUMNS = 26;
/** How far left of the view text may start that runs into it. */
const OVERFLOW_COLUMNS = 20;
const HANDLE_SIZE = 7;
const GRAB = 5;

/** The selected block: where it was started and the corner that moves. */
export type SheetSelection = { anchor: CellAt; focus: CellAt };

export const selectedRange = ({ anchor, focus }: SheetSelection): CellRange => ({
	top: Math.min(anchor.row, focus.row),
	left: Math.min(anchor.column, focus.column),
	bottom: Math.max(anchor.row, focus.row),
	right: Math.max(anchor.column, focus.column),
});

/** How the open cell was started: typing over it lets the arrow keys leave it, editing it moves the caret. */
export type SheetEntry = CellAt & { tab: string; text: string; typed: boolean };
export type EntryMove = { rows: number; columns: number };

export interface SheetGridHandle {
	focus: () => void;
}

type Drag =
	| { kind: "cells" }
	| { kind: "rows" }
	| { kind: "columns" }
	| { kind: "fill"; from: CellRange; to: CellRange }
	| { kind: "point"; from: CellAt }
	| { kind: "width"; column: number; startX: number; start: number; width: number };

type SheetGridProps = {
	clip: CellRange | null;
	entry: SheetEntry | null;
	index: number;
	/** A look being tried on the selected cells, not saved yet. */
	preview: CellLook | null;
	readOnly: boolean;
	selection: SheetSelection;
	tab: SheetTab;
	view: SheetView;
	onClear: () => void;
	onClipboard: (event: ClipboardEvent<HTMLTextAreaElement>, kind: "copy" | "cut" | "paste") => void;
	onCloseEntry: (keep: boolean, move?: EntryMove) => void;
	onEntry: (entry: SheetEntry) => void;
	onFill: (from: CellRange, to: CellRange) => void;
	/** Puts a range into the formula being typed; false when it does not take one there. */
	onPoint: (range: CellRange) => boolean;
	onSelect: (selection: SheetSelection) => void;
	onWidth: (column: number, width: number) => void;
};

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

/** The last index whose start is at or before `offset`. */
function indexAt(starts: readonly number[], offset: number): number {
	let low = 0;
	let high = starts.length - 2;
	while (low < high) {
		const middle = Math.ceil((low + high) / 2);
		if (starts[middle]! <= offset) low = middle;
		else high = middle - 1;
	}
	return low;
}

/** The block grown toward the cell on the one side it is furthest out, as a fill goes. */
function filledRange(from: CellRange, { row, column }: CellAt): CellRange {
	const down = row - from.bottom;
	const up = from.top - row;
	const right = column - from.right;
	const left = from.left - column;
	const most = Math.max(down, up, right, left);
	if (most <= 0) return from;
	if (most === down) return { ...from, bottom: row };
	if (most === up) return { ...from, top: row };
	if (most === right) return { ...from, right: column };
	return { ...from, left: column };
}

const sameRange = (a: CellRange, b: CellRange) => a.top === b.top && a.left === b.left && a.bottom === b.bottom && a.right === b.right;

/**
 * One worksheet, drawn on a canvas that stays in view while the page behind it
 * scrolls: only the cells in sight are drawn, however many there are. The keys
 * go to a real text box over the current cell, so typing, input methods, the
 * clipboard and screen readers work as in any field.
 */
export const SheetGrid = forwardRef<SheetGridHandle, SheetGridProps>(function SheetGrid({
	clip, entry, index, preview, readOnly, selection, tab, view, onClear, onClipboard, onCloseEntry, onEntry, onFill, onPoint, onSelect, onWidth,
}, ref) {
	const { t } = useTranslation();
	const scrollRef = useRef<HTMLDivElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const inputRef = useRef<HTMLTextAreaElement>(null);
	const drag = useRef<Drag | null>(null);
	const pointer = useRef({ x: 0, y: 0 });
	const frame = useRef(0);
	const [dragging, setDragging] = useState<{ column: number; width: number } | null>(null);
	const [cursor, setCursor] = useState("cursor-cell");

	const rowCount = Math.min(MAX_ROWS, Math.max(tab.rowCount, selection.focus.row, selection.anchor.row) + SPARE_ROWS);
	const columnCount = Math.min(MAX_COLUMNS, Math.max(tab.columnCount, selection.focus.column, selection.anchor.column) + SPARE_COLUMNS);
	const starts = useMemo(() => {
		const list = [0];
		for (let column = 0; column < columnCount; column += 1) {
			const width = dragging?.column === column ? dragging.width : tab.widths.get(column) ?? COLUMN_WIDTH;
			list.push(list[column]! + width);
		}
		return list;
	}, [columnCount, dragging, tab.widths]);
	const { row: activeRow, column: activeColumn } = selection.anchor;
	const activeText = view.text(index, activeRow, activeColumn);

	const draw = useCallback(() => {
		const canvas = canvasRef.current;
		const scroller = scrollRef.current;
		const context = canvas?.getContext("2d");
		if (!canvas || !scroller || !context) return;
		const width = scroller.clientWidth;
		const height = scroller.clientHeight;
		const scale = window.devicePixelRatio || 1;
		if (canvas.width !== Math.round(width * scale) || canvas.height !== Math.round(height * scale)) {
			canvas.width = Math.round(width * scale);
			canvas.height = Math.round(height * scale);
			canvas.style.width = `${width}px`;
			canvas.style.height = `${height}px`;
		}
		const css = getComputedStyle(canvas);
		const [paper, ink, line, header, headerLine, headerInk, accent] = ["--sheet-paper", "--sheet-ink", "--sheet-line", "--sheet-header", "--sheet-header-line", "--sheet-header-ink", "--sheet-accent"].map((name) => css.getPropertyValue(name).trim());
		const family = css.fontFamily;
		const left = scroller.scrollLeft;
		const top = scroller.scrollTop;
		const firstRow = Math.floor(top / ROW_HEIGHT);
		const lastRow = Math.min(rowCount - 1, Math.floor((top + height - HEADER_HEIGHT) / ROW_HEIGHT));
		const firstColumn = indexAt(starts, left);
		const lastColumn = Math.min(columnCount - 1, indexAt(starts, left + width - HEADER_WIDTH));
		const x = (column: number) => HEADER_WIDTH + starts[column]! - left;
		const y = (row: number) => HEADER_HEIGHT + row * ROW_HEIGHT - top;
		const range = selectedRange(selection);
		const inRange = (row: number, column: number) => row >= range.top && row <= range.bottom && column >= range.left && column <= range.right;
		const lookAt = (row: number, column: number): CellLook | undefined => {
			const look = tab.cells.get(cellKey(row, column))?.look;
			return preview && inRange(row, column) ? { ...look, ...preview } : look;
		};
		const box = ({ top: t0, left: l0, bottom, right }: CellRange) => {
			const x0 = Math.max(x(Math.min(l0, columnCount - 1)), HEADER_WIDTH - 4);
			const y0 = Math.max(y(t0), HEADER_HEIGHT - 4);
			return { x: x0, y: y0, width: Math.min(x(Math.min(right, columnCount - 1) + 1), width + 4) - x0, height: Math.min(y(bottom + 1), height + 4) - y0 };
		};

		context.setTransform(scale, 0, 0, scale, 0, 0);
		context.textBaseline = "middle";
		context.fillStyle = paper!;
		context.fillRect(0, 0, width, height);
		context.save();
		context.beginPath();
		context.rect(HEADER_WIDTH, HEADER_HEIGHT, width - HEADER_WIDTH, height - HEADER_HEIGHT);
		context.clip();
		for (let row = firstRow; row <= lastRow; row += 1) {
			for (let column = firstColumn; column <= lastColumn; column += 1) {
				const fill = lookAt(row, column)?.fill;
				if (!fill) continue;
				// A colour the canvas cannot read leaves the last one set.
				context.fillStyle = paper!;
				context.fillStyle = fill;
				context.fillRect(x(column), y(row), starts[column + 1]! - starts[column]!, ROW_HEIGHT);
			}
		}
		context.fillStyle = line!;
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
					context.fillStyle = paper!;
					for (let next = column; starts[next + 1]! - starts[column]! < Math.min(room, needed); next += 1) if (!lookAt(row, next)?.fill && !lookAt(row, next + 1)?.fill) context.fillRect(x(next + 1) - 1, y(row), 1, ROW_HEIGHT - 1);
				}
			}
			context.save();
			context.beginPath();
			context.rect(x(column), y(row), room - 1, ROW_HEIGHT - 1);
			context.clip();
			context.textAlign = align;
			context.fillStyle = ink!;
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

		const several = !sameRange(range, { top: activeRow, left: activeColumn, bottom: activeRow, right: activeColumn });
		context.fillStyle = accent!;
		if (several) {
			const all = box(range);
			context.save();
			context.globalAlpha = 0.1;
			context.fillRect(all.x, all.y, all.width, all.height);
			context.restore();
		}
		const outline = (at: CellRange, thick: number, dash: number[] = []) => {
			const { x: x0, y: y0, width: w, height: h } = box(at);
			context.strokeStyle = accent!;
			context.lineWidth = thick;
			context.setLineDash(dash);
			context.strokeRect(x0 - 0.5, y0 - 0.5, w, h);
			context.setLineDash([]);
		};
		outline(range, several ? 1 : 2);
		if (several) outline({ top: activeRow, left: activeColumn, bottom: activeRow, right: activeColumn }, 2);
		if (clip) outline(clip, 1, [4, 3]);
		if (drag.current?.kind === "fill") outline(drag.current.to, 1, [2, 2]);
		if (!readOnly && !entry) {
			const all = box(range);
			context.fillStyle = paper!;
			context.fillRect(all.x + all.width - HANDLE_SIZE / 2 - 1.5, all.y + all.height - HANDLE_SIZE / 2 - 1.5, HANDLE_SIZE + 2, HANDLE_SIZE + 2);
			context.fillStyle = accent!;
			context.fillRect(all.x + all.width - HANDLE_SIZE / 2 - 0.5, all.y + all.height - HANDLE_SIZE / 2 - 0.5, HANDLE_SIZE, HANDLE_SIZE);
		}
		context.restore();

		context.font = `400 12px ${family}`;
		context.textAlign = "center";
		const heading = (text: string, x0: number, y0: number, w: number, h: number, picked: boolean) => {
			context.fillStyle = picked ? headerLine! : header!;
			context.fillRect(x0, y0, w, h);
			context.fillStyle = headerLine!;
			context.fillRect(x0 + w - 1, y0, 1, h);
			context.fillRect(x0, y0 + h - 1, w, 1);
			context.fillStyle = picked ? ink! : headerInk!;
			context.fillText(text, x0 + w / 2, y0 + h / 2);
		};
		for (let column = firstColumn; column <= lastColumn; column += 1) heading(columnLetters(column), x(column), 0, starts[column + 1]! - starts[column]!, HEADER_HEIGHT, column >= range.left && column <= range.right);
		for (let row = firstRow; row <= lastRow; row += 1) heading(String(row + 1), 0, y(row), HEADER_WIDTH, ROW_HEIGHT, row >= range.top && row <= range.bottom);
		heading("", 0, 0, HEADER_WIDTH, HEADER_HEIGHT, false);
	}, [activeColumn, activeRow, clip, columnCount, entry, index, preview, readOnly, rowCount, selection, starts, tab, view]);

	const drawRef = useRef(draw);
	const schedule = useCallback(() => {
		if (frame.current) return;
		frame.current = requestAnimationFrame(() => {
			frame.current = 0;
			drawRef.current();
		});
	}, []);
	useLayoutEffect(() => {
		drawRef.current = draw;
		draw();
	}, [draw]);
	useEffect(() => {
		const scroller = scrollRef.current;
		if (!scroller) return;
		const observer = new ResizeObserver(schedule);
		observer.observe(scroller);
		void document.fonts?.ready.then(schedule);
		return () => {
			observer.disconnect();
			cancelAnimationFrame(frame.current);
			frame.current = 0;
		};
	}, [schedule]);

	const reveal = useCallback(({ row, column }: CellAt) => {
		const scroller = scrollRef.current;
		if (!scroller || starts[column + 1] === undefined) return;
		const roomX = scroller.clientWidth - HEADER_WIDTH;
		const roomY = scroller.clientHeight - HEADER_HEIGHT;
		if (starts[column]! < scroller.scrollLeft || starts[column + 1]! - starts[column]! > roomX) scroller.scrollLeft = starts[column]!;
		else if (starts[column + 1]! > scroller.scrollLeft + roomX) scroller.scrollLeft = starts[column + 1]! - roomX;
		if (row * ROW_HEIGHT < scroller.scrollTop) scroller.scrollTop = row * ROW_HEIGHT;
		else if ((row + 1) * ROW_HEIGHT > scroller.scrollTop + roomY) scroller.scrollTop = (row + 1) * ROW_HEIGHT - roomY;
	}, [starts]);
	// After the render that grew the sheet to hold it.
	const revealRef = useRef(reveal);
	revealRef.current = reveal;
	useEffect(() => {
		// A whole row or column, and a drag, scroll for themselves.
		if (!drag.current) revealRef.current(selection.focus);
	}, [index, selection]);

	useImperativeHandle(ref, () => ({ focus: () => inputRef.current?.focus({ preventScroll: true }) }), []);

	// The box holds the cell's text, selected: typing replaces it, and a screen reader says it.
	const open = entry !== null;
	useLayoutEffect(() => {
		const input = inputRef.current;
		if (!open && input && document.activeElement === input) input.select();
	}, [activeColumn, activeRow, activeText, index, open]);

	const place = (event: { clientX: number; clientY: number }) => {
		const bounds = canvasRef.current!.getBoundingClientRect();
		return { x: event.clientX - bounds.left, y: event.clientY - bounds.top };
	};
	const cellAt = ({ x, y }: { x: number; y: number }): CellAt => {
		const scroller = scrollRef.current!;
		return {
			row: clamp(Math.floor((y - HEADER_HEIGHT + scroller.scrollTop) / ROW_HEIGHT), 0, rowCount - 1),
			column: indexAt(starts, Math.max(0, x - HEADER_WIDTH + scroller.scrollLeft)),
		};
	};
	/** The column whose right edge is under the pointer in the header. */
	const edgeAt = ({ x, y }: { x: number; y: number }): number | null => {
		if (readOnly || y >= HEADER_HEIGHT || x < HEADER_WIDTH) return null;
		const offset = x - HEADER_WIDTH + scrollRef.current!.scrollLeft;
		const column = indexAt(starts, offset);
		if (starts[column + 1]! - offset <= GRAB) return column;
		return column > 0 && offset - starts[column]! <= GRAB ? column - 1 : null;
	};
	const onHandle = ({ x, y }: { x: number; y: number }): boolean => {
		if (readOnly || entry || x < HEADER_WIDTH || y < HEADER_HEIGHT) return false;
		const { bottom, right } = selectedRange(selection);
		const scroller = scrollRef.current!;
		return Math.abs(x - (HEADER_WIDTH + starts[right + 1]! - scroller.scrollLeft)) <= GRAB && Math.abs(y - (HEADER_HEIGHT + (bottom + 1) * ROW_HEIGHT - scroller.scrollTop)) <= GRAB;
	};
	const lastRow = Math.max(0, tab.rowCount - 1);
	const lastColumn = Math.max(0, tab.columnCount - 1);

	const dragTo = (point: { x: number; y: number }) => {
		const current = drag.current;
		if (!current) return;
		const cell = cellAt(point);
		switch (current.kind) {
			case "width":
				current.width = clamp(Math.round(current.start + point.x - current.startX), MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH);
				return setDragging({ column: current.column, width: current.width });
			case "fill":
				current.to = filledRange(current.from, cell);
				return schedule();
			case "point":
				return void onPoint(selectedRange({ anchor: current.from, focus: cell }));
			case "rows":
				return onSelect({ ...selection, focus: { row: cell.row, column: selection.focus.column } });
			case "columns":
				return onSelect({ ...selection, focus: { row: selection.focus.row, column: cell.column } });
			case "cells":
				if (cell.row !== selection.focus.row || cell.column !== selection.focus.column) onSelect({ ...selection, focus: cell });
		}
	};
	const dragToRef = useRef(dragTo);
	dragToRef.current = dragTo;

	/** While a drag is held past an edge, the sheet scrolls under it. */
	const autoScroll = () => {
		const scroller = scrollRef.current;
		const current = drag.current;
		if (!scroller || !current) return;
		if (current.kind !== "width") {
			const { x, y } = pointer.current;
			const past = (at: number, from: number, to: number) => at < from ? at - from : at > to ? at - to : 0;
			const dx = current.kind === "rows" ? 0 : past(x, HEADER_WIDTH, scroller.clientWidth);
			const dy = current.kind === "columns" ? 0 : past(y, HEADER_HEIGHT, scroller.clientHeight);
			if (dx || dy) {
				scroller.scrollBy(clamp(dx, -40, 40), clamp(dy, -40, 40));
				dragToRef.current(pointer.current);
			}
		}
		requestAnimationFrame(autoScroll);
	};

	const onPointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
		// Focus stays in the text box.
		event.preventDefault();
		const point = place(event);
		const cell = cellAt(point);
		if (event.button !== 0 || (event.ctrlKey && isMacPlatform())) {
			// A menu opens on what is selected, or selects what it opens on.
			const { top, left, bottom, right } = selectedRange(selection);
			const inRows = cell.row >= top && cell.row <= bottom;
			const inColumns = cell.column >= left && cell.column <= right;
			if (entry) onCloseEntry(true);
			if (point.y < HEADER_HEIGHT) {
				if (!inColumns) onSelect({ anchor: { row: 0, column: cell.column }, focus: { row: lastRow, column: cell.column } });
			} else if (point.x < HEADER_WIDTH) {
				if (!inRows) onSelect({ anchor: { row: cell.row, column: 0 }, focus: { row: cell.row, column: lastColumn } });
			} else if (!inRows || !inColumns) onSelect({ anchor: cell, focus: cell });
			return;
		}
		const inCells = point.x >= HEADER_WIDTH && point.y >= HEADER_HEIGHT;
		let started: Drag;
		const edge = edgeAt(point);
		if (inCells && entry && onPoint({ top: cell.row, left: cell.column, bottom: cell.row, right: cell.column })) started = { kind: "point", from: cell };
		else {
			inputRef.current?.focus({ preventScroll: true });
			if (entry) onCloseEntry(true);
			if (edge !== null) {
				const width = starts[edge + 1]! - starts[edge]!;
				started = { kind: "width", column: edge, startX: point.x, start: width, width };
			} else if (onHandle(point)) {
				const from = selectedRange(selection);
				started = { kind: "fill", from, to: from };
			} else if (inCells) {
				started = { kind: "cells" };
				onSelect({ anchor: event.shiftKey ? selection.anchor : cell, focus: cell });
			} else if (point.y >= HEADER_HEIGHT) {
				started = { kind: "rows" };
				onSelect({ anchor: { row: event.shiftKey ? selection.anchor.row : cell.row, column: 0 }, focus: { row: cell.row, column: lastColumn } });
			} else if (point.x >= HEADER_WIDTH) {
				started = { kind: "columns" };
				onSelect({ anchor: { row: 0, column: event.shiftKey ? selection.anchor.column : cell.column }, focus: { row: lastRow, column: cell.column } });
			} else {
				return onSelect({ anchor: { row: 0, column: 0 }, focus: { row: lastRow, column: lastColumn } });
			}
		}
		pointer.current = point;
		drag.current = started;
		event.currentTarget.setPointerCapture(event.pointerId);
		requestAnimationFrame(autoScroll);
	};
	const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
		const point = place(event);
		pointer.current = point;
		if (drag.current) return dragTo(point);
		setCursor(edgeAt(point) !== null ? "cursor-col-resize" : onHandle(point) ? "cursor-crosshair" : point.x < HEADER_WIDTH || point.y < HEADER_HEIGHT ? "cursor-default" : "cursor-cell");
	};
	const endDrag = (keep: boolean) => {
		const ended = drag.current;
		drag.current = null;
		setDragging(null);
		if (keep && ended?.kind === "width" && ended.width !== ended.start) onWidth(ended.column, ended.width);
		if (keep && ended?.kind === "fill" && !sameRange(ended.from, ended.to)) onFill(ended.from, ended.to);
		schedule();
	};

	/** The width that shows the column's longest text. */
	const fitColumn = (column: number) => {
		const context = canvasRef.current?.getContext("2d");
		if (!context) return;
		let widest = 0;
		context.save();
		for (let row = 0; row < tab.rowCount; row += 1) {
			const text = view.text(index, row, column);
			if (!text) continue;
			context.font = `${tab.cells.get(cellKey(row, column))?.look?.bold ? 600 : 400} ${FONT_SIZE}px ${getComputedStyle(canvasRef.current!).fontFamily}`;
			widest = Math.max(widest, context.measureText(text).width);
		}
		context.restore();
		if (widest) onWidth(column, clamp(Math.ceil(widest) + CELL_PADDING * 2 + 2, MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH));
	};

	const edit = (text: string, typed: boolean) => {
		if (!readOnly) onEntry({ tab: tab.name, row: activeRow, column: activeColumn, text, typed });
	};
	const editCell = () => edit(tab.cells.get(cellKey(activeRow, activeColumn))?.input ?? "", false);

	/** The next cell with text that way, or the end of the run of cells with text, as Ctrl and an arrow go. */
	const jump = ({ row, column }: CellAt, rows: number, columns: number): CellAt => {
		const filled = (at: CellAt) => view.text(index, at.row, at.column) !== "";
		const inside = (at: CellAt) => at.row >= 0 && at.column >= 0 && at.row <= Math.max(lastRow, row) && at.column <= Math.max(lastColumn, column);
		const next = (at: CellAt) => ({ row: at.row + rows, column: at.column + columns });
		let at = { row, column };
		if (!inside(next(at))) return at;
		const run = filled(at) && filled(next(at));
		do at = next(at);
		while (inside(next(at)) && (run ? filled(next(at)) : !filled(at)));
		return at;
	};

	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		if (event.nativeEvent.isComposing) return;
		const { key, shiftKey } = event;
		const primary = isMacPlatform() ? event.metaKey : event.ctrlKey;
		if (entry) {
			const arrow = entry.typed && !entry.text.startsWith("=") && !shiftKey && !primary && !event.altKey ? ARROWS[key] : undefined;
			if (key === "Escape") onCloseEntry(false);
			else if (key === "Enter" && !event.altKey && !primary) onCloseEntry(true, { rows: shiftKey ? -1 : 1, columns: 0 });
			else if (key === "Enter") {
				const input = event.currentTarget;
				input.setRangeText("\n", input.selectionStart, input.selectionEnd, "end");
				onEntry({ ...entry, text: input.value });
			} else if (key === "Tab") onCloseEntry(true, { rows: 0, columns: shiftKey ? -1 : 1 });
			else if (arrow) onCloseEntry(true, arrow);
			else return;
			event.preventDefault();
			return;
		}
		const go = (to: CellAt) => {
			const focus = { row: clamp(to.row, 0, MAX_ROWS - 1), column: clamp(to.column, 0, MAX_COLUMNS - 1) };
			onSelect({ anchor: shiftKey && key !== "Tab" && key !== "Enter" ? selection.anchor : focus, focus });
		};
		const from = shiftKey ? selection.focus : selection.anchor;
		const page = Math.max(1, Math.floor(((scrollRef.current?.clientHeight ?? 0) - HEADER_HEIGHT) / ROW_HEIGHT) - 1);
		const arrow = ARROWS[key];
		if (arrow && !event.altKey) go(primary ? jump(from, arrow.rows, arrow.columns) : { row: from.row + arrow.rows, column: from.column + arrow.columns });
		else if (key === "Tab") go({ row: activeRow, column: activeColumn + (shiftKey ? -1 : 1) });
		else if (key === "Enter" && !primary && !event.altKey) {
			if (readOnly || shiftKey) go({ row: activeRow + (shiftKey ? -1 : 1), column: activeColumn });
			else editCell();
		} else if (key === "F2") editCell();
		else if (key === "Home") go({ row: primary ? 0 : from.row, column: 0 });
		else if (key === "End") go({ row: primary ? lastRow : from.row, column: lastColumn });
		else if (key === "PageDown" || key === "PageUp") go({ row: from.row + (key === "PageDown" ? page : -page), column: from.column });
		else if (key === "Delete" || key === "Backspace") onClear();
		else if (primary && key.toLowerCase() === "a") onSelect({ anchor: { row: lastRow, column: lastColumn }, focus: { row: 0, column: 0 } });
		else return;
		event.preventDefault();
	};

	const at = entry && entry.tab === tab.name ? entry : selection.anchor;
	const sizes = { "--sheet-width": `${HEADER_WIDTH + starts.at(-1)!}px`, "--sheet-height": `${HEADER_HEIGHT + rowCount * ROW_HEIGHT}px` };
	const cellBox = {
		"--cell-left": `${HEADER_WIDTH + (starts[at.column] ?? 0)}px`,
		"--cell-top": `${HEADER_HEIGHT + at.row * ROW_HEIGHT}px`,
		"--cell-width": `${(starts[at.column + 1] ?? 0) - (starts[at.column] ?? 0) - 1}px`,
	};
	return (
		<div className="sheet-grid board-scrollbar relative h-full overflow-auto bg-white" data-artifact-scroll="" onScroll={schedule} ref={scrollRef}>
			<div className="relative h-(--sheet-height) min-h-full w-(--sheet-width) min-w-full" style={sizes as CSSProperties}>
				<canvas
					aria-hidden="true"
					className={cn("sticky top-0 left-0 block touch-none", cursor)}
					onDoubleClick={(event) => {
						const point = place(event);
						const edge = edgeAt(point);
						if (edge !== null) fitColumn(edge);
						else if (point.x >= HEADER_WIDTH && point.y >= HEADER_HEIGHT && !entry) editCell();
					}}
					onLostPointerCapture={() => { if (drag.current) endDrag(false); }}
					// The press would take the focus from the text box.
					onMouseDown={(event) => event.preventDefault()}
					onPointerCancel={() => endDrag(false)}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={() => endDrag(true)}
					ref={canvasRef}
				/>
				<textarea
					aria-label={t("artifacts.sheets.cell", { cell: cellName(at), sheet: tab.name })}
					autoComplete="off"
					data-sheet-entry=""
					className={cn(
						"absolute top-(--cell-top) left-(--cell-left) resize-none overflow-hidden px-1 text-control whitespace-pre text-sheet-foreground",
						entry ? "field-sizing-content min-h-6 min-w-(--cell-width) bg-white py-0.5 outline-2 outline-logo-accent" : "pointer-events-none h-6 w-(--cell-width) opacity-0",
					)}
					onBlur={(event) => {
						// Not when the window itself lost the focus, nor for the formula bar, which edits the same cell.
						if (!entry || document.activeElement === event.currentTarget) return;
						if (event.relatedTarget instanceof HTMLElement && event.relatedTarget.closest("[data-sheet-entry]")) return;
						onCloseEntry(true);
					}}
					onChange={(event) => entry ? onEntry({ ...entry, text: event.target.value }) : edit(event.target.value, true)}
					onCopy={(event) => { if (!entry) onClipboard(event, "copy"); }}
					onCut={(event) => { if (!entry) onClipboard(event, "cut"); }}
					onFocus={(event) => { if (!entry) event.currentTarget.select(); }}
					onKeyDown={onKeyDown}
					onPaste={(event) => { if (!entry) onClipboard(event, "paste"); }}
					readOnly={readOnly}
					ref={inputRef}
					rows={1}
					spellCheck={false}
					style={cellBox as CSSProperties}
					// An empty cell still needs something selected for the clipboard's copy to fire.
					value={entry ? entry.text : activeText || " "}
				/>
			</div>
		</div>
	);
});

const ARROWS: Readonly<Record<string, EntryMove | undefined>> = {
	ArrowDown: { rows: 1, columns: 0 },
	ArrowUp: { rows: -1, columns: 0 },
	ArrowRight: { rows: 0, columns: 1 },
	ArrowLeft: { rows: 0, columns: -1 },
};
