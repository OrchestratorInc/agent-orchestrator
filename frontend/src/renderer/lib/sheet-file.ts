import { attributesOf, encode, mergeStyle, type SourceStyle } from "./artifact-source-edits";
import { escapeText, sourceTags } from "./artifact-text-edits";
import { isFormula, MAX_COLUMNS, MAX_ROWS } from "./sheet-formulas";

export type CellAlign = "left" | "center" | "right";
export type CellLook = { align?: CellAlign; bold?: boolean; color?: string; fill?: string; italic?: boolean; strike?: boolean; underline?: boolean };
/** What a person typed (`=` starts a formula, `'` keeps the rest as text), with its number format and look. */
export type SheetCell = { input: string; format?: string; look?: CellLook };
export type SheetTab = {
	name: string;
	cells: Map<number, SheetCell>;
	/** What the file shows for each formula, for a reader without the app. */
	results: Map<number, string>;
	widths: Map<number, number>;
	/** Each row's height, for those the file sets. */
	heights: Map<number, number>;
	rowCount: number;
	columnCount: number;
};

export type CellEdit = { row: number; column: number; before: SheetCell | undefined; after: SheetCell | undefined };
export type CellResult = { row: number; column: number; text: string };
/** One change to a workbook's rows, columns or sheets. */
export type SheetStep =
	| { kind: "insertRows" | "deleteRows" | "insertColumns" | "deleteColumns"; tab: string; at: number; count: number }
	| { kind: "width"; tab: string; at: number; count: number; width: number }
	| { kind: "height"; tab: string; at: number; count: number; height: number }
	| { kind: "addTab"; tab: string }
	| { kind: "renameTab"; tab: string; name: string }
	| { kind: "deleteTab"; tab: string };
/** One gesture: the step first, then the cells as they are placed after it. */
export type SheetChange = {
	step?: SheetStep;
	cells: { tab: string; edits: CellEdit[] }[];
	results: { tab: string; cells: CellResult[] }[];
};

type Tag = { start: number; end: number; name: string };
type CellPlace = { tag: Tag; inner: number; end: number };
type RowPlace = { tag: Tag; start: number; close: number; end: number; cells: CellPlace[] };
type TablePlace = { tag: Tag; close: number; end: number; name: string; rows: RowPlace[]; columns: Tag[]; columnsAt: number | null; captionEnd: number | null };
type Splice = { start: number; end: number; text: string };

export const cellKey = (row: number, column: number) => row * MAX_COLUMNS + column;
export const keyRow = (key: number) => Math.floor(key / MAX_COLUMNS);
export const keyColumn = (key: number) => key % MAX_COLUMNS;

export { isSheetPath } from "../../../../packages/shared/artifacts/artifact-names";

/** Excel's own rule for a sheet's name, which the formula engine keeps. */
export const isTabName = (name: string) => /^[^\\/*?:[\]]{1,31}$/.test(name) && name.trim() === name && !/^'|'$/.test(name);
const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * Each worksheet's table with where its rows and cells are in the source. Null
 * when a table is not a plain grid of closed rows and cells: a cell left open,
 * one spanning several, or a table inside a cell.
 */
function readTables(source: string): TablePlace[] | null {
	const tables: TablePlace[] = [];
	let table: TablePlace | null = null;
	let row: RowPlace | null = null;
	let cell: CellPlace | null = null;
	for (const tag of sourceTags(source)) {
		const { name, closing } = tag;
		if (!table) {
			if (name !== "table" || closing) continue;
			const sheet = attributesOf(source, tag).find((attribute) => attribute.name === "data-sheet")?.value;
			if (sheet === undefined) continue;
			if (!isTabName(sheet) || tables.some((other) => sameName(other.name, sheet))) return null;
			table = { tag, close: 0, end: 0, name: sheet, rows: [], columns: [], columnsAt: null, captionEnd: null };
		} else if (name === "table") {
			if (!closing || row) return null;
			tables.push({ ...table, close: tag.start, end: tag.end });
			table = null;
		} else if (name === "tr") {
			if (closing) {
				if (!row || cell) return null;
				table.rows.push({ ...row, close: tag.start, end: tag.end });
				row = null;
			} else {
				if (row || table.rows.length >= MAX_ROWS) return null;
				row = { tag, start: tag.start, close: 0, end: 0, cells: [] };
			}
		} else if (name === "td" || name === "th") {
			if (!row) return null;
			if (closing) {
				if (!cell || cell.tag.name !== name) return null;
				row.cells.push({ ...cell, inner: tag.start, end: tag.end });
				cell = null;
			} else {
				if (cell || row.cells.length >= MAX_COLUMNS) return null;
				cell = { tag, inner: 0, end: 0 };
			}
		} else if (name === "col" && !closing) table.columns.push(tag);
		else if (name === "colgroup" && closing) table.columnsAt = tag.start;
		else if (name === "caption" && closing) table.captionEnd = tag.end;
	}
	return table || !tables.length ? null : tables;
}

const ENTITIES: Readonly<Record<string, string>> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&nbsp;": "\u00a0" };

function decodeText(html: string): string {
	if (!/[<&]/.test(html)) return html;
	const text = html.replace(/<br\s*\/?>/gi, "\uE000");
	const plain = /<|&(?!(?:amp|lt|gt|quot|#39|nbsp);)/.test(text)
		? new DOMParser().parseFromString(`<body>${text}`, "text/html").body.textContent ?? ""
		: text.replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity]!);
	return plain;
}

/** Text as a page shows it: runs of space are one, and none at a line's ends. */
const collapse = (text: string) => text.replace(/[ \t\n\f\r]+/g, " ").replace(/ ?\uE000 ?/g, "\uE000").replace(/^ | $/g, "").replaceAll("\uE000", "\n");

/** Typed text as the file can hold it. */
export const cleanInput = (text: string) => text.replace(/\r\n?/g, "\n").replace(/[\0\uE000]/g, "");

function styleOf(value: string): Map<string, string> {
	return new Map(value.split(";").flatMap((part) => {
		const colon = part.indexOf(":");
		return colon > 0 ? [[part.slice(0, colon).trim().toLowerCase(), part.slice(colon + 1).trim()]] : [];
	}));
}

function readLook(style: string, heading: boolean): CellLook | undefined {
	const look: CellLook = {};
	const values = styleOf(style);
	const weight = values.get("font-weight");
	if (weight ? /^bold/.test(weight) || Number(weight) >= 600 : heading) look.bold = true;
	if (values.get("font-style") === "italic") look.italic = true;
	const line = `${values.get("text-decoration") ?? ""} ${values.get("text-decoration-line") ?? ""}`;
	if (/\bunderline\b/.test(line)) look.underline = true;
	if (/\bline-through\b/.test(line)) look.strike = true;
	const align = values.get("text-align");
	if (align === "left" || align === "center" || align === "right") look.align = align;
	const color = values.get("color");
	if (color) look.color = color;
	const fill = values.get("background-color") ?? values.get("background");
	if (fill && !/url\(|gradient/i.test(fill)) look.fill = fill;
	return Object.keys(look).length ? look : undefined;
}

function readCell(source: string, { tag, inner }: CellPlace): { cell: SheetCell; result: string | undefined } | null {
	const attributes = tag.end - tag.start === 4 ? [] : attributesOf(source, { ...tag, closing: false });
	const value = (name: string) => attributes.find((attribute) => attribute.name === name)?.value;
	if (Number(value("colspan") ?? 1) !== 1 || Number(value("rowspan") ?? 1) !== 1) return null;
	const raw = decodeText(source.slice(tag.end, inner));
	const text = value("data-spaces") === undefined ? collapse(raw) : raw.replaceAll("\uE000", "\n");
	const formula = value("data-formula");
	const written = formula !== undefined && isFormula(formula);
	const cell: SheetCell = { input: written ? formula : value("data-text") === undefined ? text : `'${text}` };
	const format = value("data-format");
	if (format) cell.format = format;
	const look = readLook(value("style") ?? "", tag.name === "th");
	if (look) cell.look = look;
	return { cell, result: written ? text : undefined };
}

const styledSize = (attributes: ReturnType<typeof attributesOf>, name: "width" | "height") =>
	Number.parseFloat(styleOf(attributes.find((attribute) => attribute.name === "style")?.value ?? "").get(name) ?? "");

function columnWidths(source: string, columns: readonly Tag[]): Map<number, number> | null {
	const widths = new Map<number, number>();
	for (const [column, tag] of columns.entries()) {
		const attributes = attributesOf(source, { ...tag, closing: false });
		if (Number(attributes.find((attribute) => attribute.name === "span")?.value ?? 1) !== 1) return null;
		const width = styledSize(attributes, "width");
		if (width > 0) widths.set(column, width);
	}
	return widths;
}

function readTab(source: string, table: TablePlace): SheetTab | null {
	const widths = columnWidths(source, table.columns);
	if (!widths) return null;
	const tab: SheetTab = { name: table.name, cells: new Map(), results: new Map(), widths, heights: new Map(), rowCount: table.rows.length, columnCount: 0 };
	for (const [row, place] of table.rows.entries()) {
		tab.columnCount = Math.max(tab.columnCount, place.cells.length);
		const height = place.tag.end - place.tag.start === 4 ? 0 : styledSize(attributesOf(source, { ...place.tag, closing: false }), "height");
		if (height > 0) tab.heights.set(row, height);
		for (const [column, each] of place.cells.entries()) {
			const read = readCell(source, each);
			if (!read) return null;
			if (read.cell.input || read.cell.format || read.cell.look) tab.cells.set(cellKey(row, column), read.cell);
			if (read.result !== undefined) tab.results.set(cellKey(row, column), read.result);
		}
	}
	return tab;
}

/** The file's worksheets, or null when it has none or one is not a plain grid. */
export function readSheetTabs(source: string): SheetTab[] | null {
	const tabs = readTables(source)?.map((table) => readTab(source, table));
	return tabs?.every((tab): tab is SheetTab => tab !== null) ? tabs : null;
}

function spliced(source: string, splices: Splice[]): string {
	const parts: string[] = [];
	let from = 0;
	for (const splice of splices.sort((a, b) => a.start - b.start)) {
		parts.push(source.slice(from, splice.start), splice.text);
		from = splice.end;
	}
	return parts.join("") + source.slice(from);
}

const LOOKS = ["align", "bold", "color", "fill", "italic", "strike", "underline"] as const;

export function sameCell(a: SheetCell | undefined, b: SheetCell | undefined): boolean {
	return (a?.input ?? "") === (b?.input ?? "") && (a?.format ?? "") === (b?.format ?? "")
		&& LOOKS.every((name) => (a?.look?.[name] || undefined) === (b?.look?.[name] || undefined));
}

/** The inline style that turns one look into another: an empty value removes the property. */
function lookStyle(before: CellLook | undefined, after: CellLook | undefined, heading: boolean): SourceStyle {
	const style: Record<string, string> = {};
	if (Boolean(before?.bold) !== Boolean(after?.bold)) style["font-weight"] = after?.bold ? "bold" : heading ? "normal" : "";
	if (Boolean(before?.italic) !== Boolean(after?.italic)) style["font-style"] = after?.italic ? "italic" : "";
	if (Boolean(before?.underline) !== Boolean(after?.underline) || Boolean(before?.strike) !== Boolean(after?.strike)) {
		style["text-decoration"] = [after?.underline ? "underline" : "", after?.strike ? "line-through" : ""].filter(Boolean).join(" ");
		style["text-decoration-line"] = "";
	}
	if (before?.align !== after?.align) style["text-align"] = after?.align ?? "";
	if (before?.color !== after?.color) style.color = after?.color ?? "";
	if (before?.fill !== after?.fill) {
		style["background-color"] = after?.fill ?? "";
		style.background = "";
	}
	return style;
}

type Written = { attributes: Record<string, string | null>; html: string };

const textHtml = (text: string) => escapeText(text).replaceAll("\n", "<br>");

function writeInput(input: string, result: string): Written {
	const formula = isFormula(input);
	const quoted = !formula && input.startsWith("'");
	const text = formula ? result : quoted ? input.slice(1) : input;
	return {
		attributes: {
			"data-formula": formula ? input : null,
			"data-text": quoted ? "" : null,
			"data-spaces": collapse(text.replaceAll("\n", "\uE000")) === text ? null : "",
		},
		html: textHtml(text),
	};
}

function tagWith(source: string, tag: Tag, changes: Readonly<Record<string, string | null>>, style?: SourceStyle): string {
	const attributes = new Map(attributesOf(source, { ...tag, closing: false }).map(({ name, start, end }) => [name, source.slice(start, end)]));
	for (const [name, value] of Object.entries(changes)) {
		if (value === null) attributes.delete(name);
		else attributes.set(name, value ? `${name}="${encode(value)}"` : name);
	}
	if (style && Object.keys(style).length) {
		const current = attributesOf(source, { ...tag, closing: false }).find((attribute) => attribute.name === "style")?.value ?? "";
		const merged = mergeStyle(current, style);
		if (merged) attributes.set("style", `style="${encode(merged)}"`);
		else attributes.delete("style");
	}
	return `<${[source.slice(tag.start + 1, tag.start + 1 + tag.name.length), ...attributes.values()].join(" ")}>`;
}

const EMPTY_TAG = "<td>";

function newCell(cell: SheetCell | undefined, result: string): string {
	if (!cell) return "<td></td>";
	const { attributes, html } = writeInput(cell.input, result);
	const tag = tagWith(EMPTY_TAG, { start: 0, end: 4, name: "td" }, { ...attributes, ...(cell.format ? { "data-format": cell.format } : {}) }, lookStyle(undefined, cell.look, false));
	return `${tag}${html}</td>`;
}

/** The line break and indent an element starts with, when it stands on a line of its own. */
const lineBefore = (source: string, at: number) => /\r?\n[ \t]*$/.exec(source.slice(Math.max(0, at - 200), at))?.[0] ?? "";

/** Writes the cells into one table. Null when one of them is no longer as the person saw it. */
function cellSplices(source: string, table: TablePlace, edits: readonly CellEdit[], results: readonly CellResult[]): Splice[] | null {
	const splices: Splice[] = [];
	const shown = new Map(results.map((result) => [cellKey(result.row, result.column), result.text]));
	const added = new Map<number, Map<number, SheetCell>>();
	for (const { row, column, before, after } of edits) {
		const key = cellKey(row, column);
		const place = table.rows[row]?.cells[column];
		if (!place) {
			if (!sameCell(before, undefined)) return null;
			if (!after || sameCell(after, undefined)) continue;
			const cells = added.get(row) ?? new Map<number, SheetCell>();
			cells.set(column, after);
			added.set(row, cells);
			continue;
		}
		const now = readCell(source, place);
		if (!now || !sameCell(now.cell, before)) return null;
		const input = after?.input ?? "";
		const typed = now.cell.input === input ? undefined : writeInput(input, shown.get(key) ?? "");
		const tag = tagWith(source, place.tag, { ...typed?.attributes, "data-format": after?.format ?? null }, lookStyle(now.cell.look, after?.look, place.tag.name === "th"));
		splices.push({ start: place.tag.start, end: place.tag.end, text: tag });
		if (typed) {
			splices.push({ start: place.tag.end, end: place.inner, text: typed.html });
			shown.delete(key);
		}
	}
	const retagged = new Set(edits.map((edit) => cellKey(edit.row, edit.column)));
	for (const [key, text] of shown) {
		const place = table.rows[keyRow(key)]?.cells[keyColumn(key)];
		if (!place) continue;
		const now = readCell(source, place);
		if (!now || !isFormula(now.cell.input)) continue;
		const { attributes, html } = writeInput(now.cell.input, text);
		if (!retagged.has(key)) splices.push({ start: place.tag.start, end: place.tag.end, text: tagWith(source, place.tag, attributes) });
		splices.push({ start: place.tag.end, end: place.inner, text: html });
	}
	const cellsHtml = (row: number, from: number) => {
		const cells = added.get(row);
		if (!cells) return "";
		const last = Math.max(...cells.keys());
		return Array.from({ length: Math.max(0, last - from + 1) }, (_, i) => newCell(cells.get(from + i), shown.get(cellKey(row, from + i)) ?? "")).join("");
	};
	for (const [row, place] of table.rows.entries()) {
		if (added.has(row)) splices.push({ start: place.close, end: place.close, text: cellsHtml(row, place.cells.length) });
	}
	const lastRow = Math.max(-1, ...added.keys());
	if (lastRow >= table.rows.length) {
		const previous = table.rows.at(-1);
		const line = previous ? lineBefore(source, previous.start) : "\n  ";
		const at = previous?.end ?? table.close;
		let html = "";
		for (let row = table.rows.length; row <= lastRow; row += 1) html += `${line}<tr>${cellsHtml(row, 0)}</tr>`;
		splices.push({ start: at, end: at, text: previous ? html : `${html}\n` });
	}
	return splices;
}

function withLine(source: string, start: number, end: number): Splice {
	return { start: start - lineBefore(source, start).length, end, text: "" };
}

function stepSplices(source: string, tables: readonly TablePlace[], step: SheetStep): Splice[] | null {
	if (step.kind === "addTab") {
		if (!isTabName(step.tab) || tables.some((table) => sameName(table.name, step.tab))) return null;
		const last = tables.at(-1)!;
		const line = lineBefore(source, last.tag.start) || "\n";
		return [{ start: last.end, end: last.end, text: `${line}<table data-sheet="${encode(step.tab)}">${line}  <tr><td></td></tr>${line}</table>` }];
	}
	const table = tables.find((each) => each.name === step.tab);
	if (!table) return null;
	const { rows, columns } = table;
	switch (step.kind) {
		case "deleteTab":
			return tables.length > 1 ? [withLine(source, table.tag.start, table.end)] : null;
		case "renameTab":
			if (!isTabName(step.name) || tables.some((other) => other !== table && sameName(other.name, step.name))) return null;
			return [{ start: table.tag.start, end: table.tag.end, text: tagWith(source, table.tag, { "data-sheet": step.name }) }];
		case "insertRows": {
			const next = rows[step.at];
			if (!next) return [];
			return [{ start: next.start, end: next.start, text: `<tr></tr>${lineBefore(source, next.start)}`.repeat(step.count) }];
		}
		case "deleteRows":
			return rows.slice(step.at, step.at + step.count).map((row) => withLine(source, row.start, row.end));
		case "insertColumns": {
			const cells = rows.flatMap((row) => row.cells[step.at] ? [{ start: row.cells[step.at]!.tag.start, text: "<td></td>".repeat(step.count) }] : []);
			const column = columns[step.at];
			return [...cells, ...(column ? [{ start: column.start, text: "<col>".repeat(step.count) }] : [])].map((each) => ({ ...each, end: each.start }));
		}
		case "deleteColumns": {
			const cells = rows.flatMap((row) => row.cells.slice(step.at, step.at + step.count).map((cell) => ({ start: cell.tag.start, end: cell.end, text: "" })));
			return [...cells, ...columns.slice(step.at, step.at + step.count).map((column) => ({ start: column.start, end: column.end, text: "" }))];
		}
		case "width": {
			const style = { width: `${step.width}px` };
			const kept = columns.slice(step.at, step.at + step.count).map((column) => ({ start: column.start, end: column.end, text: tagWith(source, column, {}, style) }));
			if (step.at + step.count <= columns.length) return kept;
			const html = "<col>".repeat(Math.max(0, step.at - columns.length)) + `<col style="width: ${style.width}">`.repeat(step.count - kept.length);
			const last = columns.at(-1);
			if (last) return [...kept, { start: last.end, end: last.end, text: html }];
			if (table.columnsAt !== null) return [{ start: table.columnsAt, end: table.columnsAt, text: html }];
			const at = table.captionEnd ?? table.tag.end;
			return [{ start: at, end: at, text: `${rows[0] ? lineBefore(source, rows[0].start) : ""}<colgroup>${html}</colgroup>` }];
		}
		case "height": {
			const style = { height: `${step.height}px` };
			const kept = rows.slice(step.at, step.at + step.count).map(({ tag }) => ({ start: tag.start, end: tag.end, text: tagWith(source, tag, {}, style) }));
			const more = step.count - kept.length;
			if (!more) return kept;
			const previous = rows.at(-1);
			const line = previous ? lineBefore(source, previous.start) : "\n  ";
			const at = previous?.end ?? table.close;
			const html = `${line}<tr></tr>`.repeat(Math.max(0, step.at - rows.length)) + `${line}<tr style="height: ${style.height}"></tr>`.repeat(more);
			return [...kept, { start: at, end: at, text: previous ? html : `${html}\n` }];
		}
	}
}

/** The source with one gesture written in, everything else kept as it was. Null when what it changes is not there as the person saw it. */
export function applySheetChange(source: string, { step, cells, results }: SheetChange): string | null {
	let next = source;
	if (step) {
		const tables = readTables(next);
		const splices = tables && stepSplices(next, tables, step);
		if (!splices) return null;
		next = spliced(next, splices);
	}
	if (!cells.length && !results.length) return next;
	const tables = readTables(next);
	if (!tables) return null;
	const splices: Splice[] = [];
	for (const table of tables) {
		const edits = cells.filter((each) => each.tab === table.name).flatMap((each) => each.edits);
		const shown = results.filter((each) => each.tab === table.name).flatMap((each) => each.cells);
		const made = cellSplices(next, table, edits, shown);
		if (!made) return null;
		splices.push(...made);
	}
	return cells.every((each) => tables.some((table) => table.name === each.tab)) ? spliced(next, splices) : null;
}

/** What a step makes of anything kept by cell: null for a cell it deletes. */
export function stepKey(step: SheetStep, key: number): number | null {
	const row = keyRow(key);
	const column = keyColumn(key);
	switch (step.kind) {
		case "insertRows": return row >= step.at ? cellKey(row + step.count, column) : key;
		case "deleteRows": return row < step.at ? key : row < step.at + step.count ? null : cellKey(row - step.count, column);
		case "insertColumns": return column >= step.at ? cellKey(row, column + step.count) : key;
		case "deleteColumns": return column < step.at ? key : column < step.at + step.count ? null : cellKey(row, column - step.count);
		default: return key;
	}
}

export function stepCells<T>(step: SheetStep, cells: ReadonlyMap<number, T>): Map<number, T> {
	const moved = new Map<number, T>();
	for (const [key, value] of cells) {
		const next = stepKey(step, key);
		if (next !== null) moved.set(next, value);
	}
	return moved;
}

/** What a step makes of what is kept by row. */
function stepRows(step: SheetStep, rows: ReadonlyMap<number, number>): Map<number, number> {
	return new Map(Array.from(rows).flatMap(([row, value]) => {
		const next = stepKey(step, cellKey(row, 0));
		return next === null ? [] : [[keyRow(next), value] as const];
	}));
}

const sized = (sizes: ReadonlyMap<number, number>, at: number, count: number, size: number) =>
	new Map([...sizes, ...Array.from({ length: count }, (_, i) => [at + i, size] as const)]);

/** A worksheet after a step on its rows or columns, as its file reads then. */
export function stepTab(tab: SheetTab, step: SheetStep): SheetTab {
	const next = { ...tab, cells: stepCells(step, tab.cells), results: stepCells(step, tab.results) };
	switch (step.kind) {
		case "insertRows":
			if (step.at < tab.rowCount) next.rowCount += step.count;
			next.heights = stepRows(step, tab.heights);
			break;
		case "deleteRows":
			next.rowCount -= Math.max(0, Math.min(tab.rowCount, step.at + step.count) - step.at);
			next.heights = stepRows(step, tab.heights);
			break;
		case "insertColumns":
		case "deleteColumns":
			if (step.kind === "insertColumns") next.columnCount += step.at < tab.columnCount ? step.count : 0;
			else next.columnCount -= Math.max(0, Math.min(tab.columnCount, step.at + step.count) - step.at);
			// A width is kept by its column: the first row's keys are the columns.
			next.widths = stepCells(step, tab.widths);
			break;
		case "width":
			next.widths = sized(tab.widths, step.at, step.count, step.width);
			break;
		case "height":
			next.heights = sized(tab.heights, step.at, step.count, step.height);
			next.rowCount = Math.max(tab.rowCount, step.at + step.count);
			break;
		case "addTab":
		case "deleteTab":
		case "renameTab":
			break;
	}
	return next;
}

/** What was typed in each row, and the topmost text of each column with its row. */
function layoutOf(tab: SheetTab) {
	const rows = new Map<number, string>();
	const heads = new Map<number, string>();
	for (const [key, { input }] of [...tab.cells].sort(([a], [b]) => a - b)) {
		if (!input) continue;
		const row = keyRow(key);
		const column = keyColumn(key);
		rows.set(row, `${rows.get(row) ?? ""}${column}\0${input}\0`);
		if (!heads.has(column)) heads.set(column, `${row}\0${input}`);
	}
	return { rows, heads };
}

/**
 * Whether these places hold the same rows and columns in a newer worksheet.
 * False when unsure: an empty cell looks the same after a row is put in above it.
 */
export function samePlaces(before: SheetTab, now: SheetTab, places: readonly { row: number; column: number }[]): boolean {
	if (before === now) return true;
	const was = layoutOf(before);
	const is = layoutOf(now);
	const same = (row: number) => was.rows.get(row) === is.rows.get(row);
	const lastColumn = places.reduce((last, { column }) => Math.max(last, column), -1);
	for (let column = 0; column <= lastColumn; column += 1) if (was.heads.get(column) !== is.heads.get(column)) return false;
	const rows = new Set(places.map(({ row }) => row));
	if (before.rowCount !== now.rowCount) {
		// Rows were added or taken away: only what is above that has not moved.
		const lastRow = places.reduce((last, { row }) => Math.max(last, row), -1);
		for (let row = 0; row <= lastRow; row += 1) if (!same(row)) return false;
		// Among rows that read the same, one more or one less may be any of them.
		const last = Math.max(before.rowCount, now.rowCount);
		const alikeUntil = (texts: ReadonlyMap<number, string>) => {
			let row = lastRow + 1;
			while (row < last && texts.get(row) === texts.get(lastRow)) row += 1;
			return row;
		};
		return lastRow < 0 || alikeUntil(was.rows) === alikeUntil(is.rows);
	}
	const nearest = (from: number, by: 1 | -1) => {
		for (let row = from + by; row >= 0 && row < now.rowCount; row += by) if (was.rows.has(row) || is.rows.has(row)) return same(row);
		return true;
	};
	for (const row of rows) if (!same(row) || (!was.rows.has(row) && !(nearest(row, -1) && nearest(row, 1)))) return false;
	return true;
}

/** Whether every cell changed is still in the row and column it was in when the file read `before`. */
export function keepsPlaces(before: string, now: string, cells: SheetChange["cells"]): boolean {
	const was = readSheetTabs(before);
	const is = readSheetTabs(now);
	return cells.every(({ tab, edits }) => {
		const from = was?.find((each) => each.name === tab);
		const to = is?.find((each) => each.name === tab);
		return Boolean(from && to && samePlaces(from, to, edits));
	});
}
