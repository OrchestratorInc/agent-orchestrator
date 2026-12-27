import { useVirtualizer } from "@tanstack/react-virtual";
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { readXlsxInWorker } from "../../lib/read-xlsx";
import type { XlsxCell, XlsxMerge, XlsxSheet, XlsxStyle, XlsxWorkbook } from "../../lib/xlsx-model";
import { cn } from "../../lib/utils";
import { PanelMessage } from "../WorkspaceDiffView";
import { Pressable } from "../ui/pressable";

const HEADER_HEIGHT = 22;
const HEADER_WIDTH = 48;
/** Rows and columns drawn past each edge of the viewport. */
const OVERSCAN = 8;
/** How far one cell's text may run over empty cells, and what it is measured by. */
const MAX_OVERFLOW_PX = 1_200;
const MAX_OVERFLOW_COLUMNS = 256;
const MAX_COVER_SEARCH = 50_000;
const CHARACTER_PX = 7;
const CELL_PADDING_PX = 10;
/** No character of a number is wider, so one this fits needs no measuring. */
const WIDEST_DIGIT_PX = 12;

export function columnName(index: number): string {
	let name = "";
	for (let rest = index + 1; rest > 0; rest = Math.floor((rest - 1) / 26)) name = String.fromCharCode(65 + (rest - 1) % 26) + name;
	return name;
}

const cellKey = (row: number, column: number) => `${row}:${column}`;

function cssOf(style: XlsxStyle | undefined): CSSProperties {
	if (!style) return {};
	return {
		alignItems: style.verticalAlign === "top" ? "flex-start" : style.verticalAlign === "middle" ? "center" : "flex-end",
		backgroundColor: style.background,
		color: style.color,
		fontStyle: style.italic ? "italic" : undefined,
		fontWeight: style.bold ? 600 : undefined,
		justifyContent: style.align === "center" ? "center" : style.align === "right" ? "flex-end" : undefined,
		textAlign: style.align,
		textDecoration: [style.underline && "underline", style.strike && "line-through"].filter(Boolean).join(" ") || undefined,
		whiteSpace: style.wrap ? "pre-wrap" : "pre",
	};
}

let canvas: CanvasRenderingContext2D | null | undefined;

/** A text's width as a cell draws it; an estimate where there is no canvas. */
function measured(text: string, bold: boolean, family: string): number {
	canvas ??= document.createElement("canvas").getContext("2d");
	if (!canvas) return text.length * CHARACTER_PX;
	canvas.font = `${bold ? 600 : 400} 12px ${family || "sans-serif"}`;
	return canvas.measureText(text).width;
}

/**
 * A number or date as it fits its cell. Cut, it would read as another value,
 * so as in Excel a plain number is rounded and anything else shows #.
 */
export function fittedNumber(text: string, general: boolean, fits: (text: string) => boolean): string {
	if (fits(text)) return text;
	const value = Number(text);
	if (general && text !== "" && Number.isFinite(value)) {
		const decimals = /^-?\d+\.(\d+)$/.exec(text)?.[1].length ?? 0;
		// Rounding a very small one would leave nothing of it.
		for (let digits = Math.abs(value) < 0.001 ? -1 : decimals - 1; digits >= 0; digits -= 1) {
			const rounded = value.toFixed(digits);
			if (fits(rounded)) return rounded;
		}
		for (let digits = 5; digits >= 0; digits -= 1) {
			const exponent = value.toExponential(digits).replace(/e([+-])(\d)$/, "e$10$2").toUpperCase();
			if (fits(exponent)) return exponent;
		}
	}
	let hashes = "#";
	while (hashes.length < text.length && fits(`${hashes}#`)) hashes += "#";
	return hashes;
}

/** An Excel workbook: its sheets as tabs under a grid that draws only the cells in view. */
export function XlsxView({ bytes, onError, onShown, path }: {
	bytes: Uint8Array;
	onError: (error: unknown) => void;
	onShown: () => void;
	path: string;
}) {
	const { t } = useTranslation();
	const [workbook, setWorkbook] = useState<XlsxWorkbook | null>(null);
	const [selected, setSelected] = useState(0);
	const callbacks = useRef({ onError, onShown });
	callbacks.current = { onError, onShown };

	useEffect(() => {
		const abort = new AbortController();
		readXlsxInWorker(bytes, abort.signal).then((read) => {
			if (abort.signal.aborted) return;
			setWorkbook(read);
			callbacks.current.onShown();
		}, (error: unknown) => {
			if (!abort.signal.aborted) callbacks.current.onError(error);
		});
		return () => abort.abort();
	}, [bytes]);

	if (!workbook) return null;
	// The file may have been rewritten with fewer sheets.
	const index = Math.min(selected, Math.max(0, workbook.sheets.length - 1));
	const sheet = workbook.sheets[index];
	return (
		<div className="flex h-full min-h-0 flex-col" data-testid="xlsx-view">
			{!sheet || sheet.cells.length === 0 ? <div className="min-h-0 flex-1"><PanelMessage>{t(sheet?.truncated ? "files.office.sheetNotRead" : "files.emptyTable")}</PanelMessage></div>
				: <SheetGrid key={index} label={`${path} ${sheet.name}`} sheet={sheet} styles={workbook.styles} />}
			{sheet?.truncated && sheet.cells.length > 0 ? <p className="shrink-0 border-t border-border px-3 py-1.5 text-caption text-muted-foreground" role="status">{t("files.office.truncated", { cells: sheet.cells.length.toLocaleString() })}</p> : null}
			{workbook.sheets.length > 1 ? (
				<div aria-label={t("files.office.sheets")} className="flex shrink-0 gap-1 overflow-x-auto border-t border-border bg-background px-2 py-1" role="tablist">
					{workbook.sheets.map((entry, at) => (
						<Pressable
							aria-selected={at === index}
							className={cn("shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-interactive-hover hover:text-foreground", at === index && "bg-interactive-hover text-foreground")}
							// Two sheets may share a name.
							key={at}
							onClick={() => setSelected(at)}
							role="tab"
						>
							{entry.name}
						</Pressable>
					))}
				</div>
			) : null}
		</div>
	);
}

function SheetGrid({ label, sheet, styles }: { label: string; sheet: XlsxSheet; styles: XlsxStyle[] }) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const family = useRef<string | undefined>(undefined);
	const cells = useMemo(() => new Map<string, XlsxCell>(sheet.cells.map((cell) => [cellKey(cell.row, cell.column), cell])), [sheet]);
	const mergeOrigins = useMemo(() => new Set(sheet.merges.map((merge) => cellKey(merge.top, merge.left))), [sheet]);
	// Each row's merges, found the first time the row is asked about.
	const mergesOn = useMemo(() => {
		const rowMerges = new Map<number, XlsxMerge[]>();
		return (row: number) => {
			let found = rowMerges.get(row);
			if (!found) rowMerges.set(row, found = sheet.merges.filter((merge) => row >= merge.top && row <= merge.bottom));
			return found;
		};
	}, [sheet.merges]);
	const rows = useVirtualizer({
		count: sheet.rowCount,
		estimateSize: (row) => sheet.rowHeights[row] ?? sheet.defaultRowHeight,
		getScrollElement: () => scrollRef.current,
		overscan: OVERSCAN,
		paddingStart: HEADER_HEIGHT,
	});
	const columns = useVirtualizer({
		count: sheet.columnCount,
		estimateSize: (column) => sheet.columnWidths[column] ?? sheet.defaultColumnWidth,
		getScrollElement: () => scrollRef.current,
		horizontal: true,
		overscan: OVERSCAN,
		paddingStart: HEADER_WIDTH,
	});
	const rowItems = rows.getVirtualItems();
	const columnItems = columns.getVirtualItems();
	const firstRow = rowItems[0]?.index ?? 0;
	const lastRow = rowItems.at(-1)?.index ?? -1;
	const firstColumn = columnItems[0]?.index ?? 0;
	const lastColumn = columnItems.at(-1)?.index ?? -1;
	const rowStart = (row: number) => rows.measurementsCache[row]?.start ?? 0;
	const rowEnd = (row: number) => rows.measurementsCache[row]?.end ?? 0;
	const columnStart = (column: number) => columns.measurementsCache[column]?.start ?? 0;
	const columnEnd = (column: number) => columns.measurementsCache[column]?.end ?? 0;
	const inView = (merge: XlsxMerge) => merge.top <= lastRow && merge.bottom >= firstRow && merge.left <= lastColumn && merge.right >= firstColumn;
	const merges = sheet.merges.filter(inView);
	// A cell under a merge is drawn by the merge, from its top-left cell. Those in
	// view are found once; Excel never overlaps merges, and in a file that does,
	// the search stops at a limit.
	const coveredInView = new Set<string>();
	let search = 0;
	cover: for (const merge of merges) {
		for (let row = Math.max(merge.top, firstRow); row <= Math.min(merge.bottom, lastRow); row += 1) {
			for (let column = Math.max(merge.left, firstColumn); column <= Math.min(merge.right, lastColumn); column += 1) {
				if (++search > MAX_COVER_SEARCH) break cover;
				coveredInView.add(cellKey(row, column));
			}
		}
	}
	// Off screen, every merge stops text, not only those in view.
	const covered = (row: number, column: number) => row >= firstRow && row <= lastRow && column >= firstColumn && column <= lastColumn
		? coveredInView.has(cellKey(row, column))
		: mergesOn(row).some((merge) => column >= merge.left && column <= merge.right);
	// Text that does not fit runs over the empty cells after it, as in Excel.
	const textWidth = (cell: XlsxCell, width: number) => {
		const style = cell.style === undefined ? undefined : styles[cell.style];
		if (style?.number || style?.wrap || style?.align === "right" || style?.align === "center") return width;
		const needed = Math.min(MAX_OVERFLOW_PX, cell.text.length * CHARACTER_PX + CELL_PADDING_PX);
		let total = width;
		// Hidden columns add nothing, so the walk is counted too.
		for (let column = cell.column + 1; total < needed && column < Math.min(sheet.columnCount, cell.column + MAX_OVERFLOW_COLUMNS); column += 1) {
			if (cells.has(cellKey(cell.row, column)) || covered(cell.row, column)) break;
			total += sheet.columnWidths[column] ?? sheet.defaultColumnWidth;
		}
		return total;
	};
	// The cell, left of the drawn columns, whose text may run into them.
	const overflowFrom = (row: number) => {
		for (let column = firstColumn - 1; column >= Math.max(0, firstColumn - MAX_OVERFLOW_COLUMNS); column -= 1) {
			if (columnStart(firstColumn) - columnStart(column) >= MAX_OVERFLOW_PX) return undefined;
			const key = cellKey(row, column);
			// A merge is drawn by itself, and text does not run out of it.
			if (mergeOrigins.has(key) || covered(row, column)) return undefined;
			const cell = cells.get(key);
			if (cell) return cell;
		}
		return undefined;
	};
	// Text running over empty cells hides their lines; the fill stays in its own cell.
	const overflowing = (cell: XlsxCell, width: number, own: number): CSSProperties & { width: number } => {
		const fill = cell.style === undefined ? undefined : styles[cell.style]?.background;
		return { backgroundColor: "white", zIndex: 1, ...(fill ? { backgroundImage: `linear-gradient(${fill}, ${fill})`, backgroundRepeat: "no-repeat", backgroundSize: `${own}px 100%` } : {}), width };
	};
	const shown = (cell: XlsxCell | undefined, width: number) => {
		const style = cell?.style === undefined ? undefined : styles[cell.style];
		if (!cell || !style?.number || cell.text.length * WIDEST_DIGIT_PX + CELL_PADDING_PX <= width) return cell?.text;
		family.current ??= scrollRef.current ? getComputedStyle(scrollRef.current).fontFamily : undefined;
		return fittedNumber(cell.text, style.number === "general", (text) => measured(text, style.bold === true, family.current ?? "") + CELL_PADDING_PX <= width);
	};
	const box = (key: string, cell: XlsxCell | undefined, place: CSSProperties & { width: number }) => {
		const text = shown(cell, place.width);
		return <div
			className="absolute flex items-end overflow-hidden border-r border-b border-sheet-line px-1 text-sheet-foreground"
			key={key}
			title={text === cell?.text ? undefined : cell?.text}
			style={{ whiteSpace: "pre", ...cssOf(cell?.style === undefined ? undefined : styles[cell.style]), ...place }}
		>
			<span className="min-w-0">{text}</span>
		</div>;
	};
	return (
		// A sheet's colors are chosen for white paper, in either app theme.
		<div aria-label={label} className="board-scrollbar relative min-h-0 flex-1 overflow-auto bg-white text-xs select-text" data-artifact-scroll="" ref={scrollRef} role="document">
			<div className="relative" style={{ height: rows.getTotalSize(), width: columns.getTotalSize() }}>
				{rowItems.flatMap((row) => columnItems.map((column) => {
					if (row.size === 0 || column.size === 0 || covered(row.index, column.index)) return null;
					const key = cellKey(row.index, column.index);
					const cell = cells.get(key);
					const width = cell ? textWidth(cell, column.size) : column.size;
					return box(key, cell, { height: row.size, left: column.start, top: row.start, width, ...(cell && width > column.size ? overflowing(cell, width, column.size) : {}) });
				}))}
				{rowItems.map((row) => {
					const cell = row.size === 0 ? undefined : overflowFrom(row.index);
					if (!cell) return null;
					const own = columnEnd(cell.column) - columnStart(cell.column);
					const width = textWidth(cell, own);
					if (own === 0 || columnStart(cell.column) + width <= columnStart(firstColumn)) return null;
					return box(cellKey(row.index, cell.column), cell, { height: row.size, left: columnStart(cell.column), top: row.start, ...overflowing(cell, width, own) });
				})}
				{merges.map((merge) => {
					const place = { height: rowEnd(merge.bottom) - rowStart(merge.top), left: columnStart(merge.left), top: rowStart(merge.top), width: columnEnd(merge.right) - columnStart(merge.left) };
					return <div className="absolute bg-white" key={`merge:${merge.top}:${merge.left}`} style={place}>{box("cell", cells.get(cellKey(merge.top, merge.left)), { ...place, left: 0, top: 0 })}</div>;
				})}
			</div>
			<div aria-hidden="true" className="pointer-events-none absolute top-0 left-0 z-10 select-none" style={{ height: rows.getTotalSize(), width: columns.getTotalSize() }}>
				<div className="sticky top-0 bg-sheet-header" style={{ height: HEADER_HEIGHT }}>
					{columnItems.map((column) => column.size === 0 ? null : (
						<div className="absolute grid h-full place-items-center border-r border-b border-sheet-header-line text-sheet-header-foreground" key={column.index} style={{ left: column.start, width: column.size }}>{columnName(column.index)}</div>
					))}
				</div>
			</div>
			<div aria-hidden="true" className="pointer-events-none absolute top-0 left-0 z-10 select-none" style={{ height: rows.getTotalSize(), width: columns.getTotalSize() }}>
				<div className="sticky left-0 bg-sheet-header" style={{ height: rows.getTotalSize(), width: HEADER_WIDTH }}>
					{rowItems.map((row) => row.size === 0 ? null : (
						<div className="absolute grid w-full place-items-center border-r border-b border-sheet-header-line text-sheet-header-foreground tabular-nums" key={row.index} style={{ height: row.size, top: row.start }}>{row.index + 1}</div>
					))}
				</div>
			</div>
			{/* The corner, over both headers. */}
			<div aria-hidden="true" className="pointer-events-none absolute top-0 left-0 z-10" style={{ height: rows.getTotalSize(), width: columns.getTotalSize() }}>
				<div className="sticky top-0 left-0 border-r border-b border-sheet-header-line bg-sheet-header" style={{ height: HEADER_HEIGHT, width: HEADER_WIDTH }} />
			</div>
		</div>
	);
}
