/**
 * An Excel workbook as the sheets the viewer draws: each cell's text as Excel
 * would show it, and its look. Read in a worker (workers/xlsx-parser.worker).
 */

import ExcelJS from "exceljs";
import JSZip from "jszip";
import { format as formatNumber } from "numfmt";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";

/** The most cells with content kept from one sheet. */
export const MAX_SHEET_CELLS = 200_000;
/** Excel's own limits: a file that names more is not one it wrote. */
const MAX_ROWS = 1_048_576;
const MAX_COLUMNS = 16_384;
const MAX_MERGES = 10_000;
/** How many rows or columns merges alone may add past a sheet's cells. */
const MAX_MERGE_REACH = 1_000;
/** Cell text past this is cut: Excel's own limit. */
const MAX_CELL_TEXT = 32_767;
/**
 * The most characters of cell text kept from a workbook. Cells that share a
 * string share it in the worker, but each gets its own copy on the way back.
 */
export const MAX_WORKBOOK_TEXT = 16 * 1024 * 1024;
/**
 * The most row XML exceljs is given, across the sheets in tab order. exceljs
 * builds every cell before any is drawn: 40 MiB of it took 825 MB and 80 MiB
 * 1.4 GB. A workbook with more shows its first rows, as Excel would open them.
 */
export const MAX_SHEET_XML = 48 * 1024 * 1024;
/** A sheet's parts after its rows, such as its merges, kept when its rows are cut. */
const MAX_SHEET_TAIL = 4 * 1024 * 1024;

const DEFAULT_COLUMN_PX = 64;
const DEFAULT_ROW_PX = 20;
const MAX_COLUMN_PX = 600;
const MAX_ROW_PX = 546;
/** What the grid's text is estimated by: most characters, a Chinese, Japanese or Korean one, a line, and a cell's padding. */
const CHARACTER_PX = 7;
const WIDE_CHARACTER_PX = 12;
const LINE_PX = 16;
const CELL_PADDING_PX = 10;
const ROW_PADDING_PX = 4;

export type XlsxStyle = {
	align?: "left" | "center" | "right";
	background?: string;
	bold?: true;
	color?: string;
	italic?: true;
	/** A number or date, which is never drawn cut: a "general" one is rounded to fit, as Excel does. */
	number?: "general" | "formatted";
	strike?: true;
	underline?: true;
	verticalAlign?: "top" | "middle";
	wrap?: true;
};

/** Row and column are 0-based; style indexes XlsxWorkbook.styles. */
export type XlsxCell = { column: number; row: number; style?: number; text: string };
export type XlsxMerge = { bottom: number; left: number; right: number; top: number };

export type XlsxSheet = {
	cells: XlsxCell[];
	columnCount: number;
	/** Widths in px, by column, where they differ from the default. */
	columnWidths: Record<number, number>;
	defaultColumnWidth: number;
	defaultRowHeight: number;
	merges: XlsxMerge[];
	name: string;
	rowCount: number;
	/** Heights in px, by row, where they differ from the default. */
	rowHeights: Record<number, number>;
	/** Cells past MAX_SHEET_CELLS were left out. */
	truncated: boolean;
};

export type XlsxWorkbook = { sheets: XlsxSheet[]; styles: XlsxStyle[] };

/** Parts of a sheet that are not drawn, most of which exceljs expands cell by cell. */
const IGNORED_NODES = [
	"autoFilter", "colBreaks", "cols", "conditionalFormatting", "dataValidations", "drawing", "extLst", "headerFooter",
	"hyperlinks", "legacyDrawing", "mergeCells", "pageSetup", "picture", "printOptions", "rowBreaks", "sheetProtection", "tableParts",
];

const KEPT_PARTS = /^(\[Content_Types\]\.xml|_rels\/\.rels|xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml|theme\/[^/]+\.xml))$/;

/** A column's letters as its 0-based number. */
function columnNumber(letters: string): number {
	let number = 0;
	for (const letter of letters) number = number * 26 + letter.charCodeAt(0) - 64;
	return number - 1;
}

function parseMerges(xml: string): XlsxMerge[] {
	const merges: XlsxMerge[] = [];
	for (const match of xml.matchAll(/<(?:\w+:)?mergeCell\b[^>]*\sref\s*=\s*["']([A-Z]{1,3})(\d{1,7}):([A-Z]{1,3})(\d{1,7})["']/g)) {
		if (merges.length === MAX_MERGES) break;
		const merge = { left: columnNumber(match[1]), top: Number(match[2]) - 1, right: columnNumber(match[3]), bottom: Number(match[4]) - 1 };
		if (merge.top >= 0 && merge.top <= merge.bottom && merge.left <= merge.right && merge.bottom < MAX_ROWS && merge.right < MAX_COLUMNS) merges.push(merge);
	}
	return merges;
}

/**
 * A row or cell tag and its attributes, in either quotes, and the tags in a
 * cell that hold its formula and its saved value, opening or closing. A row or
 * cell tag this does not read is not well formed.
 */
const SHEET_TAG = /<(\/?)(?:[^\s<>/:=]+:)?(row|c|f|v)((?:\s+[^\s<>/=]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>/g;
const ATTRIBUTE = /([^\s<>/=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
/** Comments and character data, which hold no elements. */
const NOT_MARKUP = /<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g;

/** A formula's saved result that is text, an error or TRUE/FALSE. */
type SavedResult = string | boolean | { error: string };

function savedResult(type: string | undefined, value: string): SavedResult | undefined {
	if (type === "str") return decodeXml(value);
	if (type === "b") return Number.parseInt(value, 10) !== 0;
	if (type === "e") return { error: decodeXml(value) };
	return undefined;
}

/**
 * Throws for a row or cell placed outside what a sheet can hold: exceljs goes
 * through every row up to the last. A place written any other way than plainly,
 * as with character references, is refused too. Returns, by cell, the saved
 * results exceljs loses: empty text, which it reads as no result, and text, an
 * error or TRUE/FALSE, which it turns into a date in a date-formatted cell.
 * One pass, however the tags are nested.
 */
function readPlaces(xml: string): Map<string, SavedResult> {
	const savedResults = new Map<string, SavedResult>();
	let cell: { formula: boolean; place?: string; type?: string; empty: boolean; value?: string; valueAt?: number } | undefined;
	const markup = xml.replace(NOT_MARKUP, "");
	for (const match of markup.matchAll(SHEET_TAG)) {
		const [tag, closing, name, attributes, selfClosing] = match;
		if (closing) {
			if (name === "v" && cell?.valueAt !== undefined) {
				if (cell.valueAt === match.index) cell.empty = true;
				else cell.value = markup.slice(cell.valueAt, match.index);
			}
			if (name === "c") {
				const saved = cell?.empty ? "" : cell?.value === undefined ? undefined : savedResult(cell.type, cell.value);
				if (cell?.formula && cell.place && saved !== undefined) savedResults.set(cell.place, saved);
				cell = undefined;
			}
			continue;
		}
		if (name === "f") {
			if (cell) cell.formula = true;
			continue;
		}
		if (name === "v") {
			if (cell && selfClosing) cell.empty = true;
			else if (cell) cell.valueAt = match.index + tag.length;
			continue;
		}
		let place: string | undefined;
		let type: string | undefined;
		for (const [, attribute, double, single] of attributes.matchAll(ATTRIBUTE)) {
			if (attribute === "t") type = double ?? single;
			if (attribute !== "r") continue;
			place = double ?? single ?? "";
			const row = /^[A-Z]{0,3}(\d{1,7})$/.exec(place)?.[1];
			if (row === undefined || Number(row) > MAX_ROWS) throw new AoError("XLSX_READ_ERROR", "Unsupported row number");
		}
		if (name === "c") cell = selfClosing ? undefined : { empty: false, formula: false, place, type };
	}
	return savedResults;
}

/** Columns that share a width in px, by 0-based number. */
type ColumnRange = { first: number; last: number; width: number };

/** The sheet's column widths. exceljs makes an object for each column a range names, however many. */
function parseColumns(xml: string): ColumnRange[] {
	const columns: ColumnRange[] = [];
	for (const [tag] of xml.matchAll(/<(?:\w+:)?col\s[^>]*>/g)) {
		if (columns.length === MAX_COLUMNS) break;
		const attribute = (name: string) => new RegExp(`\\s${name}\\s*=\\s*["']([^"']*)["']`).exec(tag)?.[1];
		const first = Number(attribute("min")) - 1;
		const last = Math.min(Number(attribute("max")), MAX_COLUMNS) - 1;
		const hidden = /^(1|true)$/.test(attribute("hidden") ?? "");
		const width = Number(attribute("width"));
		if (first >= 0 && last >= first && (hidden || width > 0)) columns.push({ first, last, width: hidden ? 0 : columnPx(width) });
	}
	return columns;
}

/** The workbook's theme colors in the order cells index them: light 1, dark 1, light 2, dark 2, then the accents and links. */
function parseTheme(xml: string | undefined): string[] {
	if (!xml) return [];
	return ["lt1", "dk1", "lt2", "dk2", "accent1", "accent2", "accent3", "accent4", "accent5", "accent6", "hlink", "folHlink"].map((name) => {
		const body = new RegExp(`<a:${name}>([\\s\\S]{0,300}?)</a:${name}>`).exec(xml)?.[1] ?? "";
		return /(?:lastClr|srgbClr val)="([0-9A-Fa-f]{6})"/.exec(body)?.[1] ?? "";
	});
}

/** Excel's own palette, which a cell's indexed color counts into: 0 to 7 are 8 to 15 again, and 64 and 65 are the system's text and paper. */
const PALETTE = (() => {
	const basic = "000000 FFFFFF FF0000 00FF00 0000FF FFFF00 FF00FF 00FFFF";
	return `${basic} ${basic} 800000 008000 000080 808000 800080 008080 C0C0C0 808080
		9999FF 993366 FFFFCC CCFFFF 660066 FF8080 0066CC CCCCFF 000080 FF00FF FFFF00 00FFFF 800080 800000 008080 0000FF
		00CCFF CCFFFF CCFFCC FFFF99 99CCFF FF99CC CC99FF FFCC99 3366FF 33CCCC 99CC00 FFCC00 FF9900 FF6600 666699 969696
		003366 339966 003300 333300 993300 993366 333399 333333 000000 FFFFFF`.split(/\s+/);
})();

/** The workbook's indexed colors: Excel's palette, with those the workbook changes. */
function parsePalette(xml: string): string[] {
	const start = xml.search(/<(?:\w+:)?indexedColors[\s>]/);
	if (start < 0) return PALETTE;
	const end = xml.indexOf("indexedColors>", start + 20);
	const palette = [...PALETTE];
	let index = 0;
	for (const [, hex] of xml.slice(start, end < 0 ? undefined : end).matchAll(/<(?:\w+:)?rgbColor\s+rgb\s*=\s*["'](?:[0-9A-Fa-f]{2})?([0-9A-Fa-f]{6})["']/g)) {
		if (index === 64) break;
		palette[index++] = hex;
	}
	return palette;
}

function tinted(hex: string, tint: number): string {
	const channel = (at: number) => {
		const value = Number.parseInt(hex.slice(at, at + 2), 16);
		const shifted = tint < 0 ? value * (1 + tint) : value + (255 - value) * tint;
		return Math.round(Math.min(255, Math.max(0, shifted))).toString(16).padStart(2, "0");
	};
	return `#${channel(0)}${channel(2)}${channel(4)}`;
}

/** The colors a workbook's cells refer to by number. */
type WorkbookColors = { indexed: string[]; theme: string[] };

type FileColor = { argb?: string; indexed?: number; theme?: number; tint?: number } | undefined;

function cssColor(color: FileColor, colors: WorkbookColors): string | undefined {
	if (!color) return undefined;
	// Excel ignores the alpha, and some tools leave it out.
	const hex = typeof color.argb === "string" ? /^(?:[0-9A-Fa-f]{2})?([0-9A-Fa-f]{6})$/.exec(color.argb)?.[1]
		: typeof color.theme === "number" ? colors.theme[color.theme]
		: typeof color.indexed === "number" ? colors.indexed[color.indexed] : undefined;
	return hex ? tinted(hex, typeof color.tint === "number" ? color.tint : 0) : undefined;
}

function cellStyle(cell: ExcelJS.Cell, colors: WorkbookColors, saved?: SavedResult): XlsxStyle {
	const { alignment, fill, font } = cell.style ?? {};
	const style: XlsxStyle = {};
	const result = saved ?? resultOf(cell);
	const horizontal = alignment?.horizontal;
	if (horizontal === "center" || horizontal === "centerContinuous") style.align = "center";
	else if (horizontal === "right" || horizontal === "left") style.align = horizontal;
	else if (result instanceof Date || typeof result === "number") style.align = "right";
	else if (typeof result === "boolean") style.align = "center";
	if (result instanceof Date) style.number = "formatted";
	else if (typeof result === "number" && cell.numFmt !== "@") style.number = /^general$/i.test(cell.numFmt || "General") ? "general" : "formatted";
	if (alignment?.vertical === "top" || alignment?.vertical === "middle") style.verticalAlign = alignment.vertical;
	if (alignment?.wrapText) style.wrap = true;
	if (font?.bold) style.bold = true;
	if (font?.italic) style.italic = true;
	if (font?.strike) style.strike = true;
	if (font?.underline && font.underline !== "none") style.underline = true;
	const color = cssColor(font?.color as FileColor, colors);
	if (color) style.color = color;
	if (fill?.type === "pattern" && fill.pattern === "solid") {
		const background = cssColor(fill.fgColor as FileColor, colors);
		if (background) style.background = background;
	}
	return style;
}

type ReadCell = Pick<ExcelJS.Cell, "formula" | "numFmt" | "value"> & { readonly result?: unknown };

/**
 * A formula's saved result, or the value itself. exceljs leaves a result of 0
 * or FALSE out of the formula's value, but keeps it as the cell's result.
 */
function resultOf(cell: ReadCell): unknown {
	const { value } = cell;
	if (value && typeof value === "object" && ("formula" in value || "sharedFormula" in value)) return cell.result ?? (value as { result?: unknown }).result;
	return value;
}

const DAY_MS = 86_400_000;
/** Excel's day 25569 is 1 January 1970. */
const EPOCH_DAYS = 25_569;
/** Days from 1900's count to 1904's, which some workbooks (most from old Macs) count from. */
const DAYS_1900_TO_1904 = 1_462;
/** Excel's day after 31 December 9999. */
const LAST_DAY = 2_958_466;
/** A format that counts hours, minutes or seconds in all, past a day: [h]:mm. Quoted text and escaped characters do not count. */
const ELAPSED = /\[(?:h+|m+|s+)\]/i;

/** How a cell is shown, beyond what exceljs keeps of it. */
export type CellReading = {
	/** Its formula's saved result, where exceljs loses or changes it. */
	saved?: SavedResult;
	/** The workbook counts days from 1904. */
	date1904?: boolean;
};

function formatted(value: number, numFmt: string | undefined): string {
	try {
		return formatNumber(numFmt || "General", value);
	} catch {
		// A pattern numfmt does not read.
		return String(value);
	}
}

/**
 * A date as Excel's count of days. exceljs has already moved a 1904 workbook's
 * date to the calendar, so a calendar format shows it right; a count of hours or
 * minutes is of the number as saved, which counts from 1904.
 */
function dateSerial(date: Date, numFmt: string, date1904: boolean): number {
	const days = date.getTime() / DAY_MS + EPOCH_DAYS;
	return date1904 && ELAPSED.test(numFmt.replace(/"[^"]*"|\\./g, "")) ? days - DAYS_1900_TO_1904 : days;
}

/** What a cell shows; a formula saved without a result shows itself. */
export function cellText(cell: ReadCell, reading: CellReading = {}): string {
	const value = reading.saved ?? resultOf(cell);
	if (value === null || value === undefined) return cell.formula ? `=${cell.formula}` : "";
	if (typeof value === "number") return formatted(value, cell.numFmt);
	if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
	if (value instanceof Date) {
		const numFmt = cell.numFmt || "yyyy-mm-dd";
		const serial = dateSerial(value, numFmt, reading.date1904 === true);
		// Excel shows a date or time before its first day or after 9999 as #.
		return serial >= 0 && serial < LAST_DAY ? formatted(serial, numFmt) : "########";
	}
	if (typeof value === "object") {
		if ("error" in value) return String(value.error);
		if ("richText" in value && Array.isArray(value.richText)) return value.richText.map((run: { text?: unknown }) => String(run.text ?? "")).join("");
		if ("text" in value) return typeof value.text === "object" ? cellText({ formula: cell.formula, numFmt: cell.numFmt, value: value.text as ExcelJS.CellValue }, reading) : String(value.text);
		return "";
	}
	return String(value);
}

const px = (value: number, limit: number) => Math.min(limit, Math.max(0, Math.round(value)));
/** A column width is in characters of the default font, plus its padding. */
const columnPx = (width: number) => px(width * 7 + 5, MAX_COLUMN_PX);
/** A row height is in points. */
const rowPx = (height: number) => px(height * 4 / 3, MAX_ROW_PX);

/**
 * A sheet's rows or a row's cells as exceljs holds them: sparse, so the gaps
 * cost nothing. Its eachRow and eachCell leave out an empty row, whose height
 * still matters, and a cell with a fill and no value; asked to include them,
 * they make an object for every place up to the last.
 */
function sparse<T>(holder: object, field: "_cells" | "_rows"): T[] {
	const items = (holder as Record<string, unknown>)[field];
	return Array.isArray(items) ? items as T[] : [];
}

/** The height a cell's wrapped text takes in a column `width` px wide, up to the tallest row. */
function wrappedHeight(text: string, width: number): number {
	const room = Math.max(CHARACTER_PX, width - CELL_PADDING_PX);
	const most = Math.ceil(MAX_ROW_PX / LINE_PX);
	let lines = 1;
	let used = 0;
	for (let index = 0; index < text.length && lines < most; index += 1) {
		const code = text.charCodeAt(index);
		const size = code >= 0x2e80 ? WIDE_CHARACTER_PX : CHARACTER_PX;
		if (code === 0x0a || used + size > room) {
			lines += 1;
			used = 0;
		}
		if (code !== 0x0a) used += size;
	}
	return Math.min(MAX_ROW_PX, lines * LINE_PX + ROW_PADDING_PX);
}

/** What a sheet's own XML says that exceljs does not keep. */
type SheetPart = { columns: ColumnRange[]; savedResults: Map<string, SavedResult>; merges: XlsxMerge[] };

function readSheet(sheet: ExcelJS.Worksheet, { columns, savedResults, merges }: SheetPart, date1904: boolean, colors: WorkbookColors, styleIndex: (style: XlsxStyle) => number | undefined, maxCells: number, budget: { text: number }): XlsxSheet {
	const cells: XlsxCell[] = [];
	const columnWidths: Record<number, number> = {};
	const rowHeights: Record<number, number> = {};
	// Wrapped text in rows the file gives no height: Excel fits those rows when it opens the file.
	const wrapped: XlsxCell[] = [];
	let truncated = false;
	let rowCount = 0;
	let columnCount = 0;
	sparse<ExcelJS.Row | undefined>(sheet, "_rows").forEach((row, at) => {
		if (!row || truncated) return;
		const rowNumber = at + 1;
		if (row.hidden) rowHeights[at] = 0;
		else if (row.height) rowHeights[at] = rowPx(row.height);
		sparse<ExcelJS.Cell | undefined>(row, "_cells").forEach((cell, index) => {
			const columnNumber = index + 1;
			if (!cell || columnNumber > MAX_COLUMNS || truncated) return;
			const saved = savedResults.get(cell.address);
			const text = cellText(cell, { date1904, saved }).slice(0, MAX_CELL_TEXT);
			const style = cellStyle(cell, colors, saved);
			if (!text && !style.background) return;
			if (cells.length >= maxCells || text.length > budget.text) {
				truncated = true;
				return;
			}
			budget.text -= text.length;
			const read = { row: rowNumber - 1, column: columnNumber - 1, text, style: styleIndex(style) };
			cells.push(read);
			if (style.wrap && text && !style.number && rowHeights[at] === undefined) wrapped.push(read);
			rowCount = Math.max(rowCount, rowNumber);
			columnCount = Math.max(columnCount, columnNumber);
		});
	});
	// A merge from a drawn cell is drawn whole, within a limit a whole-sheet merge meets.
	let mergedRows = rowCount;
	let mergedColumns = columnCount;
	for (const merge of merges) {
		if (merge.top >= rowCount || merge.left >= columnCount) continue;
		mergedRows = Math.max(mergedRows, merge.bottom + 1);
		mergedColumns = Math.max(mergedColumns, merge.right + 1);
	}
	rowCount = Math.min(mergedRows, rowCount + MAX_MERGE_REACH);
	columnCount = Math.min(mergedColumns, columnCount + MAX_MERGE_REACH);
	for (const range of columns) {
		for (let index = range.first; index <= Math.min(range.last, columnCount - 1); index += 1) columnWidths[index] = range.width;
	}
	const { defaultColWidth, defaultRowHeight } = sheet.properties ?? {};
	const defaultColumnWidth = defaultColWidth ? columnPx(defaultColWidth) : DEFAULT_COLUMN_PX;
	const defaultHeight = defaultRowHeight ? rowPx(defaultRowHeight) : DEFAULT_ROW_PX;
	const origins = new Map(merges.map((merge) => [`${merge.top}:${merge.left}`, merge]));
	for (const { column, row, text } of wrapped) {
		const merge = origins.get(`${row}:${column}`);
		// A merge over several rows has their room already.
		if (merge && merge.bottom > merge.top) continue;
		let width = 0;
		for (let index = column; index <= Math.min(merge?.right ?? column, columnCount - 1); index += 1) width += columnWidths[index] ?? defaultColumnWidth;
		if (width === 0) continue;
		const height = wrappedHeight(text, width);
		if (height > (rowHeights[row] ?? defaultHeight)) rowHeights[row] = height;
	}
	return {
		cells, columnCount, columnWidths, rowCount, rowHeights, truncated,
		defaultColumnWidth, defaultRowHeight: defaultHeight,
		// A merge reaching past that limit stops at it.
		merges: merges.filter((merge) => merge.top < rowCount && merge.left < columnCount)
			.map((merge) => ({ ...merge, bottom: Math.min(merge.bottom, rowCount - 1), right: Math.min(merge.right, columnCount - 1) })),
		name: sheet.name,
	};
}

/**
 * The sheet with its rows cut at the last whole row within `room` bytes, or
 * undefined when it fits. What follows the rows, such as merges, is kept when
 * it is small.
 */
function cutSheet(xml: string, room: number): string | undefined {
	if (xml.length <= room) return undefined;
	const open = /<([\w.-]+:)?sheetData\b[^>]*?(\/?)>/.exec(xml);
	if (!open || open[2] === "/") return undefined;
	const prefix = open[1] ?? "";
	const rowsStart = open.index + open[0].length;
	const close = xml.indexOf(`</${prefix}sheetData>`, rowsStart);
	if (close < 0) return undefined;
	const rowEnd = `</${prefix}row>`;
	const tail = xml.length - close <= MAX_SHEET_TAIL ? xml.slice(close) : `</${prefix}sheetData></${prefix}worksheet>`;
	const last = xml.lastIndexOf(rowEnd, Math.min(close, room - tail.length) - rowEnd.length);
	return xml.slice(0, last < rowsStart ? rowsStart : last + rowEnd.length) + tail;
}

/** Reads a workbook's visible sheets. The archive has passed checkOfficeZip. */
export async function readXlsx(bytes: Uint8Array, maxCells = MAX_SHEET_CELLS, maxText = MAX_WORKBOOK_TEXT, maxSheetXml = MAX_SHEET_XML): Promise<XlsxWorkbook> {
	const source = await JSZip.loadAsync(bytes);
	// exceljs gets only the parts that are drawn, without the named ranges,
	// which it expands cell by cell.
	const kept = new JSZip();
	const parts = new Map<string, SheetPart>();
	const colors: WorkbookColors = { indexed: PALETTE, theme: [] };
	// exceljs cuts a sheet's name at 31 characters, and throws for two alike or
	// one called History, which Excel never writes but other tools may. It reads
	// each sheet under a stand-in, and the sheet keeps its own name. It also
	// finds sheets only by r:id, so another prefix for that namespace becomes r.
	const names = new Map<string, string>();
	// Sheets whose rows were cut to fit the room left.
	const cut = new Set<string>();
	let sheetRoom = maxSheetXml;
	const sheetParts: string[] = [];
	for (const name of Object.keys(source.files)) {
		if (!KEPT_PARTS.test(name)) continue;
		if (name.startsWith("xl/worksheets/")) {
			sheetParts.push(name);
			continue;
		}
		let xml = await source.files[name].async("string");
		if (name === "xl/workbook.xml") {
			const prefix = RELATIONSHIPS_PREFIX.exec(xml)?.[1] ?? "r";
			const renamePrefix = prefix !== "r" && !/\sxmlns:r\s*=/.test(xml);
			xml = xml.replace(/<(\w+:)?definedNames\b[\s\S]*?<\/(\w+:)?definedNames>/g, "")
				.replace(/<((?:\w+:)?sheet)\b([^>]*)>/g, (_, tag: string, attributes: string) => {
					const standIn = `S${names.size + 1}`;
					const renamed = attributes.replace(/(\sname\s*=\s*)(?:"([^"]*)"|'([^']*)')/, (_name, before: string, double?: string, single?: string) => {
						names.set(standIn, decodeXml(double ?? single ?? ""));
						return `${before}"${standIn}"`;
					});
					return `<${tag}${renamePrefix ? renamed.replace(new RegExp(`(\\s)${prefix}:id(\\s*=)`), "$1r:id$2") : renamed}>`;
				});
			if (renamePrefix) xml = xml.replace(/<((?:\w+:)?workbook)\b/, `$& xmlns:r="${RELATIONSHIPS_NAMESPACE}"`);
			// exceljs counts from 1904 only for "1", though "true" says the same.
			xml = xml.replace(/(\sdate1904\s*=\s*)(["'])true\2/, '$1"1"');
		}
		if (name.startsWith("xl/theme/")) {
			if (colors.theme.length === 0) colors.theme = parseTheme(xml);
			continue;
		}
		if (name === "xl/styles.xml") {
			colors.indexed = parsePalette(xml);
			// exceljs takes bold, italic and strikethrough as on, whatever their val says.
			xml = xml.replace(/<(b|i|strike)\s+val\s*=\s*(["'])(?:0|false)\2\s*(?:\/>|><\/\1>)/g, "");
		}
		// exceljs finds a sheet only by a target written plainly from xl/.
		if (name === "xl/_rels/workbook.xml.rels") xml = withPlainTargets(xml);
		kept.file(name, xml);
	}
	// The room goes to the sheets in tab order, whatever order the archive
	// stores them in; a part no tab names comes last.
	const tabs = [...(await sheetTargets(kept)).values()];
	const order = (name: string) => {
		const at = tabs.indexOf(name);
		return at < 0 ? tabs.length : at;
	};
	for (const name of sheetParts.sort((a, b) => order(a) - order(b))) {
		let xml = await source.files[name].async("string");
		parts.set(name, { columns: parseColumns(xml), merges: parseMerges(xml), savedResults: readPlaces(xml) });
		const shorter = cutSheet(xml, Math.max(0, sheetRoom));
		if (shorter !== undefined) {
			xml = shorter;
			cut.add(name);
		}
		sheetRoom -= xml.length;
		kept.file(name, xml);
	}
	const workbook = new ExcelJS.Workbook();
	await workbook.xlsx.load(await kept.generateAsync({ type: "arraybuffer" }), { ignoreNodes: IGNORED_NODES });
	if (workbook.worksheets.length === 0) throw new AoError("XLSX_READ_ERROR", "No sheets");
	const targets = await sheetTargets(kept);
	const styles: XlsxStyle[] = [];
	const indexes = new Map<string, number>();
	const styleIndex = (style: XlsxStyle) => {
		const key = JSON.stringify(style);
		if (key === "{}") return undefined;
		const known = indexes.get(key);
		if (known !== undefined) return known;
		indexes.set(key, styles.length);
		return styles.push(style) - 1;
	};
	const budget = { text: maxText };
	const date1904 = workbook.properties?.date1904 === true;
	return {
		styles,
		sheets: workbook.worksheets.filter((sheet) => sheet.state === "visible" || sheet.state === undefined)
			.map((sheet) => {
				const target = targets.get(sheet.name) ?? "";
				const read = readSheet(sheet, parts.get(target) ?? { columns: [], merges: [], savedResults: new Map() }, date1904, colors, styleIndex, maxCells, budget);
				return { ...read, name: names.get(sheet.name) ?? sheet.name, truncated: read.truncated || cut.has(target) };
			}),
	};
}

const RELATIONSHIPS_NAMESPACE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
/** The prefix a workbook gives the relationships namespace, transitional or strict. */
const RELATIONSHIPS_PREFIX = /\sxmlns:([\w-]+)\s*=\s*["'](?:http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/relationships|http:\/\/purl\.oclc\.org\/ooxml\/officeDocument\/relationships)["']/;

function decodeXml(value: string): string {
	return value.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|lt|gt|quot|apos|amp);/g, (_, name: string) => {
		if (name.startsWith("#")) {
			const code = name[1] === "x" ? Number.parseInt(name.slice(2), 16) : Number(name.slice(1));
			return code <= 0x10ffff ? String.fromCodePoint(code) : "";
		}
		return ({ lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" } as Record<string, string>)[name] ?? "";
	});
}

/** The part a workbook relationship's target names, as the archive names it: from xl/, or from the top when it starts with /. */
function partName(target: string): string {
	const segments = target.startsWith("/") ? [] : ["xl"];
	for (const segment of target.split("/")) {
		if (segment === "..") segments.pop();
		else if (segment !== "" && segment !== ".") segments.push(segment);
	}
	return segments.join("/");
}

/** The workbook's relationships with each target inside xl/ written plainly from there, as exceljs reads them (./worksheets/a.xml becomes worksheets/a.xml). */
function withPlainTargets(xml: string): string {
	return xml.replace(/<(?:[\w.-]+:)?Relationship\b[^<>]*>/g, (tag) => {
		if (/\sTargetMode\s*=\s*["']External["']/i.test(tag)) return tag;
		return tag.replace(/(\sTarget\s*=\s*)(["'])(.*?)\2/, (whole, before: string, quote: string, target: string) => {
			const part = partName(target);
			return part.startsWith("xl/") && part.slice(3) !== target ? `${before}${quote}${part.slice(3)}${quote}` : whole;
		});
	});
}

/** Each sheet's part, by the sheet's name, in a workbook whose relationships prefix is r. */
async function sheetTargets(zip: JSZip): Promise<Map<string, string>> {
	const workbook = await zip.file("xl/workbook.xml")?.async("string") ?? "";
	const rels = await zip.file("xl/_rels/workbook.xml.rels")?.async("string") ?? "";
	const attribute = (tag: string, name: string) => new RegExp(`\\s${name}\\s*=\\s*(["'])(.*?)\\1`).exec(tag)?.[2];
	const parts = new Map<string, string>();
	for (const [tag] of rels.matchAll(/<(?:\w+:)?Relationship\b[^>]*>/g)) {
		const target = attribute(tag, "Target") ?? "";
		parts.set(attribute(tag, "Id") ?? "", partName(target));
	}
	const targets = new Map<string, string>();
	for (const [tag] of workbook.matchAll(/<(?:\w+:)?sheet\b[^>]*>/g)) targets.set(decodeXml(attribute(tag, "name") ?? ""), parts.get(attribute(tag, "r:id") ?? "") ?? "");
	return targets;
}
