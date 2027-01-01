import { memo, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, ArrowUp } from "@/components/app-icons";
import { delimitedTable, nextTableSort, sortTableRows, type TableSort } from "../../../../packages/shared/files/file-formats";
import { DRAW_WHOLE_CHARS, useBlocksNearScreen, useCopyUndrawn } from "../hooks/useBlocksNearScreen";
import { usePartlyDrawnFind, type PartlyDrawnText } from "../hooks/usePartlyDrawnFind";
import { isMacPlatform } from "../lib/platform";
import { columnWidths, estimatedRowsHeight } from "../lib/table-columns";
import { cn } from "../lib/utils";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "./ui/table";
import { Pressable } from "./ui/pressable";
import { PanelMessage } from "./WorkspaceDiffView";

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

const BLOCK_ROWS = 50;

function TableRows({ firstRow, numeric, rows, sized }: { firstRow?: number; numeric: readonly boolean[]; rows: string[][]; sized?: boolean }) {
	return rows.map((row, index) => (
		<TableRow aria-rowindex={firstRow === undefined ? undefined : firstRow + index} key={index}>
			{row.map((cell, column) => (
				<TableCell className={cn("align-top whitespace-pre-wrap break-words", !sized && "max-w-[32rem]", numeric[column] && "text-right tabular-nums")} key={column}>
					{cell}
				</TableCell>
			))}
		</TableRow>
	));
}

const TableBlock = memo(function TableBlock({ block, drawn, height, numeric, rows }: { block: number; drawn: boolean; height: number; numeric: readonly boolean[]; rows: string[][] }) {
	return (
		<TableBody data-block={block} data-drawn={drawn ? "" : undefined}>
			{drawn ? <TableRows firstRow={block * BLOCK_ROWS + 2} numeric={numeric} rows={rows} sized /> : (
				<tr aria-hidden="true"><td className="h-(--undrawn-height) p-0" colSpan={numeric.length} style={{ "--undrawn-height": `${height}px` } as CSSProperties} /></tr>
			)}
		</TableBody>
	);
});

function rowIndexOf(node: Node): number | undefined {
	const element = node instanceof Element ? node : node.parentElement;
	return Number(element?.closest("[aria-rowindex]")?.getAttribute("aria-rowindex")) || undefined;
}

/** Where in a row a selection's edge falls: its cell, and how far into the cell's text. */
function cellEdgeOf(node: Node, offset: number): { column: number; offset: number } | undefined {
	const cell = (node instanceof Element ? node : node.parentElement)?.closest("td, th");
	if (!(cell instanceof HTMLTableCellElement)) return undefined;
	const before = document.createRange();
	before.setStart(cell, 0);
	before.setEnd(node, offset);
	return { column: cell.cellIndex, offset: before.toString().length };
}

/**
 * A CSV or TSV file's rendered view: the first row is the header, and clicking
 * a header sorts by that column (ascending, descending, then file order). A
 * long one draws only its rows near the screen.
 */
export function TableFileView({ content, cut = false, path }: { content: string; cut?: boolean; path: string }) {
	const { t } = useTranslation();
	const [sort, setSort] = useState<TableSort | null>(null);
	const containerRef = useRef<HTMLDivElement>(null);
	const tableRef = useRef<HTMLTableElement>(null);
	// Numeric columns right-align so their digits line up.
	const { header, rows, numeric } = useMemo(() => delimitedTable(content, path, cut), [content, cut, path]);
	const sortedRows = useMemo(() => sortTableRows(rows, numeric, sort, collator.compare), [numeric, rows, sort]);
	const long = content.length > DRAW_WHOLE_CHARS;
	const widths = useMemo(() => long ? columnWidths(header, rows) : null, [header, long, rows]);
	const blocks = useMemo(() => widths ? Array.from({ length: Math.ceil(sortedRows.length / BLOCK_ROWS) }, (_, block) => {
		const blockRows = sortedRows.slice(block * BLOCK_ROWS, (block + 1) * BLOCK_ROWS);
		return { rows: blockRows, estimate: estimatedRowsHeight(blockRows, widths.lineChars) };
	}) : [], [sortedRows, widths]);
	const { drawn, height, show } = useBlocksNearScreen(containerRef, blocks.length, blocks);
	// Part 0 is the header, and each later one a block of rows.
	const findText = useMemo<PartlyDrawnText | null>(() => widths ? {
		count: blocks.length + 1,
		texts: (part) => part === 0 ? header : blocks[part - 1]!.rows.flat(),
		drawn: () => {
			const head = tableRef.current?.tHead;
			const bodies = Array.from(tableRef.current?.querySelectorAll<HTMLElement>("[data-drawn]") ?? [], (body) => [Number(body.dataset.block) + 1, body] as const);
			return head ? [[0, head] as const, ...bodies] : bodies;
		},
		show: (part) => {
			if (part === 0) tableRef.current?.scrollIntoView({ block: "start" });
			else show(part - 1);
		},
	} : null, [blocks, header, show, widths]);
	usePartlyDrawnFind(containerRef, findText, cut);
	useCopyUndrawn(tableRef, ({ first, last, range }) => {
		const head = tableRef.current?.tHead;
		// A selection may begin or end in another file's table.
		const startRow = tableRef.current?.contains(range.startContainer) ? rowIndexOf(range.startContainer) : undefined;
		const endRow = tableRef.current?.contains(range.endContainer) ? rowIndexOf(range.endContainer) : undefined;
		const start = startRow ?? (head && range.intersectsNode(head) ? 1 : first * BLOCK_ROWS + 2);
		const end = endRow ?? (last + 1) * BLOCK_ROWS + 1;
		const selected = [header, ...sortedRows].slice(start - 1, end);
		const to = endRow ? cellEdgeOf(range.endContainer, range.endOffset) : undefined;
		if (to) selected.push(selected.pop()!.slice(0, to.column + 1).map((cell, column) => column === to.column ? cell.slice(0, to.offset) : cell));
		const from = startRow ? cellEdgeOf(range.startContainer, range.startOffset) : undefined;
		if (from) selected.unshift(selected.shift()!.slice(from.column).map((cell, column) => column === 0 ? cell.slice(from.offset) : cell));
		return selected.map((row) => row.join("\t")).join("\n");
	});

	if (header.length === 0) return <PanelMessage>{t("files.emptyTable")}</PanelMessage>;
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
		const range = document.createRange();
		range.selectNodeContents(table);
		selection.removeAllRanges();
		selection.addRange(range);
	};
	return (
		<div
			className={cn("p-3", widths && "@container")}
			data-drawn-in-part={widths ? "" : undefined}
			data-selection-feedback=""
			data-table-sorted={sort ? "" : undefined}
			onKeyDown={onKeyDown}
			onMouseDown={onMouseDown}
			ref={containerRef}
			tabIndex={-1}
		>
			<Table
				aria-rowcount={widths ? rows.length + 1 : undefined}
				className={cn("text-xs", widths && "min-w-(--table-min-width) table-fixed")}
				ref={tableRef}
				style={widths ? { "--table-min-width": widths.min } as CSSProperties : undefined}
			>
				{widths ? <colgroup>{widths.cells.map((width, column) => <col className="w-(--column-width)" key={column} style={{ "--column-width": width } as CSSProperties} />)}</colgroup> : null}
				<TableHeader>
					<TableRow aria-rowindex={widths ? 1 : undefined} className="hover:bg-transparent">
						{header.map((label, column) => {
							const sorted = sort?.column === column ? sort.direction : undefined;
							const SortIcon = sorted === "descending" ? ArrowDown : ArrowUp;
							return (
								<TableHead aria-sort={sorted ?? "none"} className={cn("px-0", numeric[column] && "text-right")} key={column}>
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
				{widths ? blocks.map((block, index) => (
					<TableBlock block={index} drawn={drawn.has(index)} height={height(index, block.estimate)} key={index} numeric={numeric} rows={block.rows} />
				)) : <TableBody><TableRows numeric={numeric} rows={sortedRows} /></TableBody>}
			</Table>
		</div>
	);
}
