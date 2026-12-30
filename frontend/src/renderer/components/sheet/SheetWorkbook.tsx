import { useCallback, useLayoutEffect, useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Bold, DecimalsArrowLeft, DecimalsArrowRight, Italic, Plus, Redo2, TextAlignCenter, TextAlignEnd, TextAlignStart, Undo2 } from "@/components/app-icons";
import type { SheetView, TabWrite, useSheetEditor } from "../../hooks/useSheetEditor";
import { aoBridge } from "../../lib/bridge";
import { isMacPlatform } from "../../lib/platform";
import { fillCells, pasteClip, pasteRange, readTsv, writeTsv, type SheetClip } from "../../lib/sheet-fill";
import { cellKey, cleanInput, isTabName, keyColumn, keyRow, samePlaces, type CellAlign, type CellLook, type SheetCell, type SheetStep, type SheetTab } from "../../lib/sheet-file";
import { changeDecimals, formatKind, FORMATS, type FormatKind } from "../../lib/sheet-formats";
import { cellName, closeFormula, MAX_COLUMNS, MAX_ROWS, rangeName, takesReference, type CellRange } from "../../lib/sheet-formulas";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { ColorButton, useColorSwatches, type ColorChange } from "../editor/ColorPicker";
import { EditorTool, EditorToolDivider } from "../editor/EditorTool";
import { IconChoice } from "../editor/IconChoice";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "../ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Pressable } from "../ui/pressable";
import { selectedRange, SheetGrid, type EntryMove, type SheetEntry, type SheetGridHandle, type SheetSelection } from "./SheetGrid";

const FIRST_CELL: SheetSelection = { anchor: { row: 0, column: 0 }, focus: { row: 0, column: 0 } };
const FORMAT_KINDS: readonly FormatKind[] = ["general", "number", "currency", "percent", "date"];
const within = ({ top, left, bottom, right }: CellRange, row: number, column: number) => row >= top && row <= bottom && column >= left && column <= right;
const icon = "size-icon-sm";

/** The look with what is unset left out, or none at all. */
function tidyLook(look: CellLook): CellLook | undefined {
	const kept = Object.entries(look).filter(([, value]) => value);
	return kept.length ? Object.fromEntries(kept) as CellLook : undefined;
}

/** A spreadsheet as a person edits it: its tools and formula bar over the grid, its worksheets under it. */
export function SheetWorkbook({ content, editor, onHistory, readOnly, view }: {
	content: string | null;
	editor: ReturnType<typeof useSheetEditor>;
	onHistory: (redo: boolean) => void;
	readOnly: boolean;
	view: SheetView;
}) {
	const { t } = useTranslation();
	const gridRef = useRef<SheetGridHandle>(null);
	const [tabName, setTabName] = useState<string | null>(null);
	const [selections, setSelections] = useState<ReadonlyMap<string, SheetSelection>>(new Map());
	const [entry, setEntryState] = useState<SheetEntry | null>(null);
	const [clip, setClip] = useState<SheetClip | null>(null);
	const [preview, setPreview] = useState<CellLook | null>(null);
	// Closing it moves the focus, whose own handlers must find it closed already.
	const entryRef = useRef<SheetEntry | null>(null);
	/** The worksheet as it was when the cell was opened. */
	const openedOn = useRef<SheetTab | null>(null);
	const refused = useRef(false);
	const pointed = useRef<{ start: number; end: number } | null>(null);
	const caret = useRef<number | null>(null);
	const afterMenu = useRef<(() => void) | null>(null);

	const index = Math.max(0, view.tabs.findIndex((each) => each.name === tabName));
	const tab = view.tabs[index]!;
	const selection = selections.get(tab.name) ?? FIRST_CELL;
	const range = selectedRange(selection);
	const active = selection.anchor;
	const cell = tab.cells.get(cellKey(active.row, active.column));
	const look = cell?.look;
	const { move, step, write } = editor;

	const setEntry = (next: SheetEntry | null) => {
		entryRef.current = next;
		setEntryState(next);
	};
	const select = (next: SheetSelection, on = tab.name) => {
		setPreview(null);
		setSelections((current) => new Map(current).set(on, next));
	};
	const selectRange = ({ top, left, bottom, right }: CellRange) => select({ anchor: { row: top, column: left }, focus: { row: bottom, column: right } });
	const writeHere = (writes: readonly Omit<TabWrite, "tab">[]) => write(writes.map((each) => ({ ...each, tab: tab.name })));

	const closeEntry = (keep: boolean, moved?: EntryMove) => {
		const open = entryRef.current;
		if (!open) return;
		const key = cellKey(open.row, open.column);
		const input = closeFormula(cleanInput(open.text));
		const typed = keep && input !== (openedOn.current?.cells.get(key)?.input ?? "");
		const now = view.tabs.find((each) => each.name === open.tab);
		if (typed && ((refused.current && !moved) || !openedOn.current || !now || !samePlaces(openedOn.current, now, [open]))) {
			useUiStore.getState().showGlobalToast(t("artifacts.sheets.changed"), undefined, "error");
			// Stays open over the newer sheet, so what was typed can be entered again; a press elsewhere drops it.
			if (moved && now) {
				openedOn.current = now;
				refused.current = true;
				return;
			}
			return setEntry(null);
		}
		setEntry(null);
		pointed.current = null;
		if (typed) write([{ tab: open.tab, row: open.row, column: open.column, after: { ...now?.cells.get(key), input } }]);
		if (!moved) return;
		const at = { row: Math.min(MAX_ROWS - 1, Math.max(0, open.row + moved.rows)), column: Math.min(MAX_COLUMNS - 1, Math.max(0, open.column + moved.columns)) };
		select({ anchor: at, focus: at }, open.tab);
	};

	const type = (next: SheetEntry) => {
		pointed.current = null;
		setClip(null);
		if (!entryRef.current) {
			openedOn.current = tab;
			refused.current = false;
		}
		setEntry(next);
	};

	const point = (to: CellRange): boolean => {
		const open = entryRef.current;
		const field = document.activeElement;
		if (!open || open.tab !== tab.name || !(field instanceof HTMLTextAreaElement) || !field.matches("[data-sheet-entry]")) return false;
		const at = field.selectionStart;
		const last = pointed.current;
		const start = last && last.end === at ? last.start : takesReference(open.text.slice(0, at)) ? at : null;
		if (start === null) return false;
		const name = rangeName(to);
		pointed.current = { start, end: start + name.length };
		caret.current = start + name.length;
		setEntry({ ...open, text: open.text.slice(0, start) + name + open.text.slice(at) });
		return true;
	};
	useLayoutEffect(() => {
		const field = document.activeElement;
		if (caret.current !== null && field instanceof HTMLTextAreaElement && field.matches("[data-sheet-entry]")) field.setSelectionRange(caret.current, caret.current);
		caret.current = null;
	}, [entry]);

	const eachSelected = (make: (cell: SheetCell | undefined) => SheetCell) => {
		const writes: Omit<TabWrite, "tab">[] = [];
		for (let row = range.top; row <= range.bottom; row += 1) {
			for (let column = range.left; column <= range.right; column += 1) writes.push({ row, column, after: make(tab.cells.get(cellKey(row, column))) });
		}
		writeHere(writes);
	};
	const setLook = (change: CellLook) => {
		setPreview(null);
		eachSelected((each) => ({ input: "", ...each, look: tidyLook({ ...each?.look, ...change }) }));
	};
	const setFormat = (format: string | undefined) => eachSelected((each) => ({ input: "", ...each, format }));
	const shownFormat = cell?.format ?? view.format(index, active.row, active.column);
	const decimals = (by: 1 | -1) => {
		const next = changeDecimals(shownFormat, by);
		if (next) setFormat(next);
	};
	const clear = () => {
		if (readOnly) return;
		const writes: Omit<TabWrite, "tab">[] = [];
		for (const [key, each] of tab.cells) {
			const row = keyRow(key);
			const column = keyColumn(key);
			if (each.input && within(range, row, column)) writes.push({ row, column, after: { ...each, input: "" } });
		}
		writeHere(writes);
	};
	const fill = (from: CellRange, to: CellRange) => {
		writeHere(fillCells(tab, from, to));
		selectRange(to);
	};
	const makeStep = (made: SheetStep) => {
		setClip(null);
		return step(made);
	};
	const insert = (kind: "insertRows" | "insertColumns", at: number) => {
		// Past the last row or column in use there is nothing to move.
		if (at < (kind === "insertRows" ? tab.rowCount : tab.columnCount)) makeStep({ kind, tab: tab.name, at, count: 1 });
	};
	const remove = (kind: "deleteRows" | "deleteColumns") => {
		const at = kind === "deleteRows" ? range.top : range.left;
		const end = Math.min(kind === "deleteRows" ? range.bottom + 1 : range.right + 1, kind === "deleteRows" ? tab.rowCount : tab.columnCount);
		if (end <= at || !makeStep({ kind, tab: tab.name, at, count: end - at })) return;
		const to = kind === "deleteRows" ? { row: at, column: active.column } : { row: active.row, column: at };
		select({ anchor: to, focus: to });
	};

	const paste = (raw: string) => {
		const text = raw.replace(/\r\n?/g, "\n");
		if (readOnly || !text) return;
		if (clip && clip.text === text && view.tabs.some((each) => each.name === clip.tab)) {
			const rows = clip.range.bottom - clip.range.top + 1;
			const columns = clip.range.right - clip.range.left + 1;
			const once = { top: range.top, left: range.left, bottom: range.top + rows - 1, right: range.left + columns - 1 };
			const to = clip.cut ? once : pasteRange(range, rows, columns);
			if (to.bottom >= MAX_ROWS || to.right >= MAX_COLUMNS) return;
			if (clip.cut) {
				move({ sheet: clip.tab, range: clip.range, toSheet: tab.name, to: { row: to.top, column: to.left } });
				setClip(null);
			} else writeHere(pasteClip(clip, to));
			return selectRange(to);
		}
		const rows = readTsv(text);
		const columns = Math.max(...rows.map((row) => row.length));
		const to = pasteRange(range, rows.length, columns);
		if (to.bottom >= MAX_ROWS || to.right >= MAX_COLUMNS) return;
		const writes: Omit<TabWrite, "tab">[] = [];
		for (let row = to.top; row <= to.bottom; row += 1) {
			for (let column = to.left; column <= to.right; column += 1) {
				const input = rows[(row - to.top) % rows.length]![(column - to.left) % columns] ?? "";
				writes.push({ row, column, after: { ...tab.cells.get(cellKey(row, column)), input } });
			}
		}
		writeHere(writes);
		selectRange(to);
	};
	const onClipboard = (event: ClipboardEvent<HTMLTextAreaElement>, kind: "copy" | "cut" | "paste") => {
		event.preventDefault();
		if (kind === "paste") return paste(event.clipboardData.getData("text/plain"));
		const rows = Array.from({ length: range.bottom - range.top + 1 }, (_, i) => range.top + i);
		const columns = Array.from({ length: range.right - range.left + 1 }, (_, i) => range.left + i);
		const text = writeTsv(rows.map((row) => columns.map((column) => view.text(index, row, column))));
		event.clipboardData.setData("text/plain", text);
		setClip({ tab: tab.name, range, cells: rows.map((row) => columns.map((column) => tab.cells.get(cellKey(row, column)))), cut: kind === "cut" && !readOnly, text });
	};

	const history = useCallback((redo: boolean) => {
		setClip(null);
		onHistory(redo);
	}, [onHistory]);
	const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		// A menu or colour picker opened from here is outside it, though its keys come through.
		if (event.defaultPrevented || entry || !event.currentTarget.contains(event.target as Node) || (event.target instanceof HTMLInputElement)) return;
		if (event.key === "Escape" && clip) setClip(null);
		else if (readOnly || !(isMacPlatform() ? event.metaKey : event.ctrlKey) || event.altKey) return;
		else {
			const key = event.key.toLowerCase();
			if (key === "z") history(event.shiftKey);
			else if (key === "y") history(true);
			else if (key === "b") setLook({ bold: !look?.bold });
			else if (key === "i") setLook({ italic: !look?.italic });
			else if (key === "d" && range.bottom > range.top) fill({ ...range, bottom: range.top }, range);
			else return;
		}
		event.preventDefault();
	};

	const swatches = useColorSwatches(content);
	const colored = (name: "color" | "fill", css: string): CellLook => name === "color" ? { color: css } : { fill: css };
	const color = (name: "color" | "fill") => (
		<ColorButton
			clearable
			label={t(name === "color" ? "artifacts.sheets.textColor" : "artifacts.sheets.fillColor")}
			onCancel={() => setPreview(null)}
			onChange={(css: string, change: ColorChange) => change.commit ? setLook(colored(name, css)) : setPreview(colored(name, css))}
			swatches={swatches}
			value={preview?.[name] ?? look?.[name] ?? null}
		/>
	);
	const menuItem = (label: string, run: () => void) => <ContextMenuItem onSelect={() => { afterMenu.current = run; }}>{label}</ContextMenuItem>;

	return (
		<div className="flex h-full min-h-0 flex-col bg-background" onKeyDown={onKeyDown}>
			{readOnly ? null : (
				<div aria-label={t("artifacts.sheets.tools")} className="flex h-10 shrink-0 items-center gap-0.5 overflow-x-auto border-b border-border px-2" role="toolbar">
					<EditorTool label={t("artifacts.sheets.undo")} onClick={() => history(false)} side="bottom"><Undo2 aria-hidden="true" className={icon} /></EditorTool>
					<EditorTool label={t("artifacts.sheets.redo")} onClick={() => history(true)} side="bottom"><Redo2 aria-hidden="true" className={icon} /></EditorTool>
					<EditorToolDivider />
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<EditorTool label={t("artifacts.sheets.format")} menu side="bottom" text={t(`artifacts.sheets.formats.${formatKind(shownFormat)}`)} />
						</DropdownMenuTrigger>
						<DropdownMenuContent align="start">
							<DropdownMenuRadioGroup onValueChange={(kind) => setFormat(FORMATS[kind as FormatKind])} value={formatKind(shownFormat)}>
								{FORMAT_KINDS.map((kind) => <DropdownMenuRadioItem key={kind} value={kind}>{t(`artifacts.sheets.formats.${kind}`)}</DropdownMenuRadioItem>)}
							</DropdownMenuRadioGroup>
						</DropdownMenuContent>
					</DropdownMenu>
					<EditorTool label={t("artifacts.sheets.fewerDecimals")} onClick={() => decimals(-1)} side="bottom"><DecimalsArrowLeft aria-hidden="true" className={icon} /></EditorTool>
					<EditorTool label={t("artifacts.sheets.moreDecimals")} onClick={() => decimals(1)} side="bottom"><DecimalsArrowRight aria-hidden="true" className={icon} /></EditorTool>
					<EditorToolDivider />
					<EditorTool label={t("artifacts.slides.tools.bold")} onClick={() => setLook({ bold: !look?.bold })} pressed={Boolean(look?.bold)} side="bottom"><Bold aria-hidden="true" className={icon} /></EditorTool>
					<EditorTool label={t("artifacts.slides.tools.italic")} onClick={() => setLook({ italic: !look?.italic })} pressed={Boolean(look?.italic)} side="bottom"><Italic aria-hidden="true" className={icon} /></EditorTool>
					<IconChoice<CellAlign>
						label={t("artifacts.slides.tools.align")}
						// The current one again goes back to how the value aligns itself.
						onPick={(align) => setLook({ align: look?.align === align ? undefined : align })}
						options={[
							{ value: "left", icon: <TextAlignStart aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.alignLeft") },
							{ value: "center", icon: <TextAlignCenter aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.alignCenter") },
							{ value: "right", icon: <TextAlignEnd aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.alignRight") },
						]}
						side="bottom"
						value={look?.align ?? null}
					/>
					<EditorToolDivider />
					{color("color")}
					{color("fill")}
				</div>
			)}
			<div className="flex h-9 shrink-0 items-center gap-1 border-b border-border px-2">
				<span className="w-14 shrink-0 truncate px-1 text-xs text-muted-foreground tabular-nums">{range.top === range.bottom && range.left === range.right ? cellName(active) : rangeName(range)}</span>
				<textarea
					aria-label={t("artifacts.sheets.formula")}
					autoComplete="off"
					className="h-7 min-w-0 flex-1 resize-none overflow-hidden rounded-(--radius-control) bg-input/50 px-2 py-1 text-control whitespace-pre text-foreground outline-none"
					data-sheet-entry=""
					onBlur={(event) => {
						if (document.activeElement === event.currentTarget) return;
						if (event.relatedTarget instanceof HTMLElement && event.relatedTarget.closest("[data-sheet-entry]")) return;
						closeEntry(true);
					}}
					onChange={(event) => { if (entry) type({ ...entry, text: event.target.value }); }}
					onFocus={() => { if (!readOnly && !entryRef.current) type({ ...active, tab: tab.name, text: cell?.input ?? "", typed: false }); }}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape" && event.key !== "Tab") || (event.key === "Enter" && event.altKey)) return;
						if (!entryRef.current) return;
						event.preventDefault();
						if (event.key === "Escape") closeEntry(false);
						else closeEntry(true, event.key === "Tab" ? { rows: 0, columns: event.shiftKey ? -1 : 1 } : { rows: event.shiftKey ? -1 : 1, columns: 0 });
						gridRef.current?.focus();
					}}
					readOnly={readOnly}
					rows={1}
					spellCheck={false}
					value={entry ? entry.text : cell?.input ?? ""}
				/>
			</div>
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div className="min-h-0 flex-1">
						<SheetGrid
							clip={clip?.tab === tab.name ? clip.range : null}
							entry={entry}
							index={index}
							key={tab.name}
							onClear={clear}
							onClipboard={onClipboard}
							onCloseEntry={closeEntry}
							onEntry={type}
							onFill={fill}
							onPoint={point}
							onSelect={select}
							onWidth={(column, width) => makeStep({ kind: "width", tab: tab.name, column, width })}
							preview={preview}
							readOnly={readOnly}
							ref={gridRef}
							selection={selection}
							tab={tab}
							view={view}
						/>
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent
					onCloseAutoFocus={(event) => {
						event.preventDefault();
						gridRef.current?.focus();
						afterMenu.current?.();
						afterMenu.current = null;
					}}
				>
					{readOnly ? null : menuItem(t("artifacts.sheets.cut"), () => document.execCommand("cut"))}
					{menuItem(t("artifacts.sheets.copy"), () => document.execCommand("copy"))}
					{readOnly ? null : (
						<>
							{menuItem(t("artifacts.sheets.paste"), () => void aoBridge.clipboard.readText().then(paste, () => undefined))}
							<ContextMenuSeparator />
							{menuItem(t("artifacts.sheets.insertRowAbove"), () => insert("insertRows", range.top))}
							{menuItem(t("artifacts.sheets.insertRowBelow"), () => insert("insertRows", range.bottom + 1))}
							{menuItem(t("artifacts.sheets.insertColumnLeft"), () => insert("insertColumns", range.left))}
							{menuItem(t("artifacts.sheets.insertColumnRight"), () => insert("insertColumns", range.right + 1))}
							<ContextMenuSeparator />
							{menuItem(t("artifacts.sheets.deleteRows"), () => remove("deleteRows"))}
							{menuItem(t("artifacts.sheets.deleteColumns"), () => remove("deleteColumns"))}
							{menuItem(t("artifacts.sheets.clear"), clear)}
						</>
					)}
				</ContextMenuContent>
			</ContextMenu>
			<SheetTabs
				names={view.tabs.map((each) => each.name)}
				onPick={(name) => {
					closeEntry(true);
					setTabName(name);
				}}
				onStep={readOnly ? undefined : (made) => {
					if (!makeStep(made)) return;
					if (made.kind === "addTab") setTabName(made.tab);
					else if (made.kind === "renameTab") {
						const kept = selections.get(made.tab);
						if (kept) select(kept, made.name);
						if (tab.name === made.tab) setTabName(made.name);
					} else if (made.kind === "deleteTab" && tab.name === made.tab) setTabName(view.tabs[index === 0 ? 1 : index - 1]?.name ?? null);
				}}
				picked={tab.name}
			/>
		</div>
	);
}

/** The worksheets, under the grid as in the Excel viewer; a double press on one renames it. */
function SheetTabs({ names, onPick, onStep, picked }: { names: readonly string[]; onPick: (name: string) => void; onStep?: (step: SheetStep) => void; picked: string }) {
	const { t } = useTranslation();
	const [renaming, setRenaming] = useState<string | null>(null);
	const startRename = useRef<string | null>(null);
	const taken = (name: string) => names.some((other) => other.toLowerCase() === name.toLowerCase());
	const add = () => {
		let number = names.length + 1;
		while (taken(t("artifacts.sheets.sheetName", { number }))) number += 1;
		onStep?.({ kind: "addTab", tab: t("artifacts.sheets.sheetName", { number }) });
	};
	const rename = (from: string, typed: string) => {
		setRenaming(null);
		const name = typed.trim();
		if (!name || name === from) return;
		if (!isTabName(name) || (taken(name) && name.toLowerCase() !== from.toLowerCase())) return useUiStore.getState().showGlobalToast(t("artifacts.sheets.badName"), undefined, "error");
		onStep?.({ kind: "renameTab", tab: from, name });
	};
	if (!onStep && names.length < 2) return null;
	return (
		<div className="flex shrink-0 items-center gap-1 overflow-x-auto border-t border-border bg-background px-2 py-1">
			<div aria-label={t("artifacts.sheets.sheets")} className="flex items-center gap-1" role="tablist">
				{names.map((name) => name === renaming ? (
					<input
						aria-label={t("artifacts.sheets.newName")}
						autoFocus
						className="field-sizing-content h-6 min-w-16 rounded-md bg-input/50 px-2 text-xs text-foreground outline-none"
						defaultValue={name}
						key={name}
						maxLength={31}
						onBlur={(event) => rename(name, event.target.value)}
						onFocus={(event) => event.target.select()}
						onKeyDown={(event) => {
							if (event.nativeEvent.isComposing) return;
							if (event.key === "Enter") rename(name, event.currentTarget.value);
							else if (event.key === "Escape") setRenaming(null);
							else return;
							event.preventDefault();
							event.stopPropagation();
						}}
					/>
				) : (
					<ContextMenu key={name}>
						<ContextMenuTrigger asChild disabled={!onStep}>
							<Pressable
								aria-selected={name === picked}
								className={cn("shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-interactive-hover hover:text-foreground", name === picked && "bg-interactive-hover text-foreground")}
								onClick={() => onPick(name)}
								onDoubleClick={onStep ? () => setRenaming(name) : undefined}
								role="tab"
							>
								{name}
							</Pressable>
						</ContextMenuTrigger>
						<ContextMenuContent
							onCloseAutoFocus={(event) => {
								if (startRename.current === null) return;
								event.preventDefault();
								setRenaming(startRename.current);
								startRename.current = null;
							}}
						>
							<ContextMenuItem onSelect={() => { startRename.current = name; }}>{t("shell.rename")}</ContextMenuItem>
							<ContextMenuItem disabled={names.length < 2} onSelect={() => onStep?.({ kind: "deleteTab", tab: name })}>{t("artifacts.slides.delete")}</ContextMenuItem>
						</ContextMenuContent>
					</ContextMenu>
				))}
			</div>
			{onStep ? <EditorTool label={t("artifacts.sheets.addSheet")} onClick={add}><Plus aria-hidden="true" className={icon} /></EditorTool> : null}
		</div>
	);
}
