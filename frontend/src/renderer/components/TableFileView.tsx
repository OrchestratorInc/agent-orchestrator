import { memo, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp } from "@/components/app-icons";
import { delimitedTable, nextTableSort, sortTableRows, type TableSort } from "../../../../packages/shared/files/file-formats";
import { aoBridge } from "../lib/bridge";
import { isMacPlatform } from "../lib/platform";
import { cn } from "../lib/utils";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";
import { Pressable } from "./ui/pressable";
import { PanelMessage } from "./WorkspaceDiffView";

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const BLOCK_ROWS = 20;
const LINE_PX = 16;
const ROW_CHROME_PX = 17;
const USUAL_PANE_EM = 90;
const CHAR_EM = 0.52;
const CELL_PADDING_EM = 1.35;
const SORT_ICON_EM = 1.8;
const MAX_COLUMN_EM = 42;
const WORD = /[^\s\u2e80-\uffff]+/g;
/** Each row lays out as its own table: real cells keep the tabs between them in copied text. */
const ROW_LAYOUT = "table w-full table-fixed";

type ColumnWidths = { min: string; cells: string[]; lineChars: number[] };

function textEm(text: string): number {
	const wide = text.match(/[\u2e80-\uffff]/g)?.length ?? 0;
	const medium = text.match(/[0-9A-Zmw]/g)?.length ?? 0;
	return text.length * CHAR_EM + medium * 0.12 + wide * 0.48;
}

/** The browser's own column rule, worked out from the text: rows off screen are not laid out, so they cannot size a column. */
function columnWidths(header: readonly string[], rows: readonly string[][]): ColumnWidths {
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

/** Stands in for a block's height until it is drawn, so the scrollbar and the End key start out close. */
function estimatedHeight(rows: readonly string[][], lineChars: readonly number[]): number {
	return rows.reduce((total, row) => {
		const lines = row.reduce((most, cell, column) => Math.max(most, Math.ceil(cell.length / lineChars[column]!)), 1);
		return total + ROW_CHROME_PX + lines * LINE_PX;
	}, 0);
}

function rowBlocks(rows: string[][]): string[][][] {
	return Array.from({ length: Math.ceil(rows.length / BLOCK_ROWS) }, (_, block) => rows.slice(block * BLOCK_ROWS, (block + 1) * BLOCK_ROWS));
}

/** Chromium leaves rows it has not drawn yet out of what a screen reader can reach, so then the table is a plain one. */
function useScreenReader(): boolean {
	const [on, setOn] = useState(false);
	useEffect(() => {
		let changed = false;
		const stop = aoBridge.window.onScreenReader((next) => { changed = true; setOn(next); });
		void aoBridge.window.isScreenReaderOn().then((now) => { if (!changed) setOn(now); });
		return () => { changed = true; stop(); };
	}, []);
	return on;
}

/** Rows the browser lays out only near the screen, or all of them without `widths`; their text stays in the page for Find, selection and comments. */
const TableBlock = memo(function TableBlock({ firstRow, numeric, rows, widths }: { firstRow: number; numeric: readonly boolean[]; rows: string[][]; widths: ColumnWidths | null }) {
	return (
		<TableBody
			className={widths ? "block draw-near-screen" : undefined}
			role="rowgroup"
			style={widths ? { "--undrawn-height": `${estimatedHeight(rows, widths.lineChars)}px` } as CSSProperties : undefined}
		>
			{rows.map((row, index) => (
				<TableRow aria-rowindex={firstRow + index} className={widths ? ROW_LAYOUT : undefined} key={index} role="row">
					{row.map((cell, column) => (
						<TableCell className={cn("align-top whitespace-pre-wrap break-words", widths ? "w-(--column-width)" : "max-w-[32rem]", numeric[column] && "text-right tabular-nums")} key={column} role="cell" style={widths ? { "--column-width": widths.cells[column] } as CSSProperties : undefined}>
							{cell}
						</TableCell>
					))}
				</TableRow>
			))}
		</TableBody>
	);
});

function selectWholeTable(table: HTMLTableElement, selection: Selection) {
	const range = document.createRange();
	range.selectNodeContents(table);
	selection.removeAllRanges();
	selection.addRange(range);
}

/**
 * A CSV or TSV file's rendered view: the first row is the header, and clicking
 * a header sorts by that column (ascending, descending, then file order).
 */
export function TableFileView({ content, cut = false, path }: { content: string; cut?: boolean; path: string }) {
	const { t } = useTranslation();
	const [sort, setSort] = useState<TableSort | null>(null);
	const containerRef = useRef<HTMLDivElement>(null);
	const tableRef = useRef<HTMLTableElement>(null);
	const screenReader = useScreenReader();
	// Numeric columns right-align so their digits line up.
	const parsed = useMemo(() => delimitedTable(content, path, cut), [content, cut, path]);
	const parsedWidths = useMemo(() => screenReader ? null : columnWidths(parsed.header, parsed.rows), [parsed, screenReader]);
	const blocks = useMemo(() => rowBlocks(sortTableRows(parsed.rows, parsed.numeric, sort, collator.compare)), [parsed, sort]);
	const table = useMemo(() => ({ ...parsed, blocks, widths: parsedWidths }), [blocks, parsed, parsedWidths]);
	// The first block paints at once; the rest render in steps that leave the window responsive.
	const drawn = useDeferredValue(table, blocks.length > 1 ? { ...table, blocks: blocks.slice(0, 1) } : table);
	const { header, numeric, rows, widths } = drawn;
	// Select All pressed before every row was drawn takes in the later rows too.
	useLayoutEffect(() => {
		const selection = window.getSelection();
		const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
		if (selection && range && range.startContainer === tableRef.current && range.endContainer === tableRef.current) selectWholeTable(tableRef.current, selection);
	}, [drawn]);

	if (parsed.header.length === 0) return <PanelMessage>{t("files.emptyTable")}</PanelMessage>;
	const toggleSort = (column: number) => setSort((current) => nextTableSort(current, column));
	const onMouseDown = (event: MouseEvent<HTMLDivElement>) => {
		const target = event.target instanceof Element ? event.target : null;
		if (!target || target.closest("button, a, input, textarea, select, [contenteditable]")) return;
		containerRef.current?.focus({ preventScroll: true });
	};
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		const mod = isMacPlatform() ? event.metaKey : event.ctrlKey;
		if (!mod || event.altKey || event.shiftKey || event.key.toLowerCase() !== "a") return;
		const target = event.target;
		if (target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select"))) return;
		const table = tableRef.current;
		const selection = window.getSelection();
		if (!table || !selection) return;
		event.preventDefault();
		event.stopPropagation();
		selectWholeTable(table, selection);
	};
	return (
		<div
			className={cn("p-3", widths && "@container")}
			data-file-drawing={drawn === table ? undefined : ""}
			data-selection-feedback=""
			data-table-sorted={sort ? "" : undefined}
			onKeyDown={onKeyDown}
			onMouseDown={onMouseDown}
			ref={containerRef}
			tabIndex={-1}
		>
			<Table aria-rowcount={rows.length + 1} className={cn("text-xs", widths && "block min-w-(--table-min-width)")} ref={tableRef} role="table" style={widths ? { "--table-min-width": widths.min } as CSSProperties : undefined}>
				<TableHeader className={widths ? "block" : undefined} role="rowgroup">
					<TableRow aria-rowindex={1} className={cn(widths && ROW_LAYOUT, "hover:bg-transparent")} role="row">
						{header.map((label, column) => {
							const sorted = sort?.column === column ? sort.direction : undefined;
							const SortIcon = sorted === "descending" ? ArrowDown : ArrowUp;
							return (
								<TableHead aria-sort={sorted ?? "none"} className={cn("px-0", widths && "w-(--column-width)", numeric[column] && "text-right")} key={column} role="columnheader" style={widths ? { "--column-width": widths.cells[column] } as CSSProperties : undefined}>
									<Pressable
										className={cn("inline-flex h-full w-full items-center gap-1 rounded-xs px-2 hover:text-foreground", numeric[column] && "flex-row-reverse text-right", !sorted && "text-muted-foreground")}
										onClick={() => toggleSort(column)}
									>
										<span className="truncate">{label}</span>
										<SortIcon aria-hidden="true" className={cn("size-icon-xs shrink-0", !sorted && "invisible")} />
									</Pressable>
								</TableHead>
							);
						})}
					</TableRow>
				</TableHeader>
				{drawn.blocks.map((block, index) => <TableBlock firstRow={index * BLOCK_ROWS + 2} key={index} numeric={numeric} rows={block} widths={widths} />)}
			</Table>
		</div>
	);
}
