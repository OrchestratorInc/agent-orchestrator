import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ClipboardEvent, type CSSProperties, type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import "@ironcalc/workbook/style.css";
import { IronCalc, type IronCalcHandle } from "@ironcalc/workbook";
export { init } from "@ironcalc/workbook";
import { useTranslation } from "react-i18next";
import { Bold, ChevronDown, DecimalsArrowLeft, DecimalsArrowRight, Italic, List, MoreHorizontal, Plus, Redo2, Strikethrough, TextAlignCenter, TextAlignEnd, TextAlignStart, Underline, Undo2 } from "@/components/app-icons";
import type { ArtifactPageEdits } from "../../hooks/useArtifactPageEdits";
import type { SheetView, TabWrite, useSheetEditor } from "../../hooks/useSheetEditor";
import { subscribeToSnapshotTheme } from "../../lib/artifact-preview";
import { wheelZoomFactor } from "../../lib/artifact-zoom";
import { aoBridge } from "../../lib/bridge";
import { hexOf } from "../../lib/color";
import { isMacPlatform } from "../../lib/platform";
import { sheetColors } from "../../lib/sheet-colors";
import { fillCells, pasteClip, pasteRange, readTsv, writeTsv, type SheetClip } from "../../lib/sheet-fill";
import { cellKey, cleanInput, isTabName, keyColumn, keyRow, samePlaces, type CellAlign, type CellLook, type SheetCell, type SheetStep, type SheetTab } from "../../lib/sheet-file";
import { changeDecimals, formatKind, FORMATS, type FormatKind } from "../../lib/sheet-formats";
import { cellName, closeFormula, MAX_COLUMNS, MAX_ROWS, rangeName, readRange, type CellAt, type CellRange } from "../../lib/sheet-formulas";
import { cn } from "../../lib/utils";
import { useUiStore } from "../../stores/ui-store";
import { ColorButton, useColorSwatches, type ColorChange } from "../editor/ColorPicker";
import { EditorTool, EditorToolDivider } from "../editor/EditorTool";
import { IconChoice } from "../editor/IconChoice";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "../ui/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "../ui/dropdown-menu";
import { Pressable } from "../ui/pressable";

const FORMAT_KINDS: readonly FormatKind[] = ["general", "number", "currency", "percent", "date"];
/** Keys the grid answers itself, for moving about. */
const GRID_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Tab", "Home", "PageUp", "PageDown", "F2"]);
/** The panel widths under which the toolbar moves some of its tools into its menu. */
const WIDE = 620;
const MEDIUM = 380;
/** Trying a colour on more cells than this waits for the choice. */
const TRY_LIMIT = 2000;
const ROW_NAMES = 30;
const COLUMN_NAMES = 28;
const GAP = 8;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 4;
/** The sheet is drawn anew this long after the last zoom, or once it is this much smaller than it was drawn. */
const ZOOM_IDLE_MS = 120;
const ZOOM_OUT_LIMIT = 0.75;
const icon = "size-icon-sm";

type AxisSizes = ReturnType<ReturnType<typeof useSheetEditor>["model"]["model"]["getRowSizes"]>;

/** The row or column, from 0, at this distance from the first. */
function lineAt({ default_size: size, runs }: AxisSizes, offset: number): number {
	let at = 0;
	let start = 0;
	for (const run of runs) {
		const before = (run.first - 1 - at) * size;
		if (offset < start + before) break;
		start += before;
		at = run.first - 1;
		const count = run.last - run.first + 1;
		if (offset < start + count * run.size) return at + Math.floor((offset - start) / run.size);
		start += count * run.size;
		at = run.last;
	}
	return at + Math.floor((offset - start) / size);
}

function zoomOf(sheet: Element): number {
	return Number(getComputedStyle(sheet).getPropertyValue("--ic-zoom")) || 1;
}

/** The look with what is unset left out, or none at all. */
function tidyLook(look: CellLook): CellLook | undefined {
	const kept = Object.entries(look).filter(([, value]) => value);
	return kept.length ? Object.fromEntries(kept) as CellLook : undefined;
}

/** A spreadsheet as a person edits it: IronCalc's grid and formula bar, with the app's own tools over it and its worksheets under it. */
export function SheetWorkbook({ content, editor, edits, onHistory, readOnly, view }: {
	content: string | null;
	editor: ReturnType<typeof useSheetEditor>;
	edits: Pick<ArtifactPageEdits, "change" | "registerHandover">;
	onHistory: (redo: boolean) => void;
	readOnly: boolean;
	view: SheetView;
}) {
	const { t } = useTranslation();
	const [root, setRoot] = useState<HTMLDivElement | null>(null);
	const widget = useRef<IronCalcHandle>(null);
	const keys = useRef<HTMLTextAreaElement>(null);
	const toolbar = useRef<HTMLDivElement>(null);
	const [clip, setClip] = useState<SheetClip | null>(null);
	const [editing, setEditing] = useState(false);
	const [composing, setComposing] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
	const [panel, setPanel] = useState(WIDE);
	/** The colour of text that has none of its own. */
	const [ink, setInk] = useState<string | null>(null);
	/** The cell open for typing, and the worksheets as they were when it was opened; `handed`, with what was saved from it since. */
	const openedOn = useRef<{ tabs: readonly SheetTab[]; index: number; at: CellAt; field?: HTMLTextAreaElement; handed?: readonly SheetTab[] } | null>(null);
	const refused = useRef(false);
	const byKey = useRef(false);
	const pressed = useRef(false);
	const afterMenu = useRef<(() => void) | null>(null);
	const { discardUnsaved, model, move, step, tryLook, write } = editor;
	const { change, registerHandover } = edits;

	const place = useSyncExternalStore(model.subscribe, model.getPlace);
	const index = Math.min(place.index, view.tabs.length - 1);
	const tab = view.tabs[index]!;
	const { active, range: selected } = place;
	// A whole row or column selected is that of the cells in use.
	const range: CellRange = {
		...selected,
		bottom: selected.bottom === MAX_ROWS - 1 ? Math.max(selected.top, tab.rowCount - 1) : selected.bottom,
		right: selected.right === MAX_COLUMNS - 1 ? Math.max(selected.left, tab.columnCount - 1) : selected.right,
	};
	const cell = tab.cells.get(cellKey(active.row, active.column));
	const look = cell?.look;

	const focusGrid = () => keys.current?.focus({ preventScroll: true });
	const refresh = () => widget.current?.workbook?.refresh();
	const go = (to: CellRange, on = index, at?: CellAt) => {
		model.select(on, to, at);
		refresh();
	};
	const openTab = (at: number) => {
		model.openTab(at);
		refresh();
	};
	const writeHere = (writes: readonly Omit<TabWrite, "tab">[]) => write(writes.map((each) => ({ ...each, tab: tab.name })));

	/** Presses a key in the grid, which listens only while it has the focus itself. */
	const press = (init: KeyboardEventInit) => root?.querySelector(".ic-workbook-container")?.dispatchEvent(new window.KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }));
	/** Opens the cell with this text in it, as typing over it does. */
	const openCell = (text: string) => {
		press({ key: "Backspace" });
		const field = root?.querySelector<HTMLTextAreaElement>(".ic-worksheet-editor-wrapper textarea");
		if (!field) return;
		// Past React's own setter, which would take the event for no change.
		Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(field, text);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	};

	/** What the open cell is compared with. What was handed over counts only while the sheet still has it: that save can fail. */
	const comparedWith = ({ at, handed, index: sheet, tabs }: NonNullable<typeof openedOn.current>) => {
		if (!handed) return tabs;
		const key = cellKey(at.row, at.column);
		const shown = view.tabs.find((each) => each.name === handed[sheet]?.name)?.cells.get(key)?.input ?? "";
		return shown === (tabs[sheet]?.cells.get(key)?.input ?? "") ? tabs : handed;
	};
	const input = (sheet: number, at: CellAt, text: string) => {
		const opened = openedOn.current ? comparedWith(openedOn.current) : view.tabs;
		const again = refused.current;
		openedOn.current = null;
		refused.current = false;
		const before = opened[sheet];
		if (!before) return;
		const key = cellKey(at.row, at.column);
		const typed = closeFormula(cleanInput(text));
		if (typed === (before.cells.get(key)?.input ?? "")) return discardUnsaved();
		const on = view.tabs.findIndex((each) => each.name === before.name);
		const now = view.tabs[on];
		if (!now || (again && !byKey.current) || !samePlaces(before, now, [at])) {
			useUiStore.getState().showGlobalToast(t("artifacts.sheets.changed"), undefined, "error");
			// Opens again over the newer sheet, so what was typed can be entered once more; a press elsewhere drops it.
			if (now && byKey.current) {
				// Once the grid is done closing it, which would enter it again.
				setTimeout(() => {
					go({ top: at.row, left: at.column, bottom: at.row, right: at.column }, on);
					openCell(text);
					openedOn.current = { tabs: view.tabs, index: on, at };
					refused.current = true;
				});
			} else discardUnsaved();
			return;
		}
		setClip(null);
		write([{ tab: now.name, ...at, after: { ...now.cells.get(key), input: typed } }]);
	};

	/** Saves what is typed in the open cell as Enter does. The cell stays open: the page may not go away after all. */
	const saveOpenCell = () => {
		const opened = openedOn.current;
		if (!opened?.field || (opened.field.isConnected && document.activeElement !== opened.field)) return;
		const { at, field, index: sheet } = opened;
		const tabs = comparedWith(opened);
		const before = tabs[sheet];
		if (!before) return;
		const key = cellKey(at.row, at.column);
		const typed = closeFormula(cleanInput(field.value));
		if (typed === (before.cells.get(key)?.input ?? "")) return discardUnsaved();
		const now = view.tabs.find((each) => each.name === before.name);
		if (!now || refused.current || !samePlaces(before, now, [at])) {
			// Refused by the save hook itself, so close and quit ask before what was typed is lost.
			return change({
				rebase: "adopt",
				apply: () => null,
				onRefused: () => useUiStore.getState().showGlobalToast(t("artifacts.sheets.changed"), undefined, "error"),
			});
		}
		const after = { ...now.cells.get(key), input: typed };
		if (!write([{ tab: now.name, ...at, after }])) return;
		openedOn.current = { ...opened, handed: tabs.map((each) => each === before ? { ...now, cells: new Map(now.cells).set(key, after) } : each) };
	};
	const handOver = useRef(saveOpenCell);
	useLayoutEffect(() => { handOver.current = saveOpenCell; });
	// Undone before useSheetEditor lets go of the workbook, which an effect would not be.
	useLayoutEffect(() => readOnly ? undefined : registerHandover(() => handOver.current()), [readOnly, registerHandover]);

	const makeStep = (made: SheetStep) => {
		setClip(null);
		return step(made);
	};
	const actionsNow = {
		input,
		inputAt: (sheet: number, { row, column }: CellAt) => view.tabs[sheet]?.cells.get(cellKey(row, column))?.input ?? "",
		fill: (sheet: number, from: CellRange, to: CellRange) => {
			const on = view.tabs[sheet];
			if (on) write(fillCells(on, from, to).map((each) => ({ ...each, tab: on.name })));
		},
		resizeColumns: (sheet: number, from: number, to: number, width: number) => {
			const on = view.tabs[sheet];
			if (on) makeStep({ kind: "width", tab: on.name, at: from, count: Math.max(1, Math.min(to + 1, on.columnCount) - from), width: Math.round(width) });
		},
		resizeRows: (sheet: number, from: number, to: number, height: number) => {
			const on = view.tabs[sheet];
			if (on) makeStep({ kind: "height", tab: on.name, at: from, count: Math.max(1, Math.min(to + 1, on.rowCount) - from), height: Math.round(height) });
		},
	};
	useLayoutEffect(() => { model.actions = actionsNow; });
	useEffect(() => { widget.current?.workbook?.refresh(); }, [root, view]);

	useLayoutEffect(() => {
		if (!root) return;
		const paint = () => {
			const colors = sheetColors(root);
			const hex = (name: keyof typeof colors) => hexOf(colors[name]);
			model.paint(colors);
			setInk(hex("ink"));
			for (const [name, value] of Object.entries({
				"--palette-common-black": hex("ink"),
				"--palette-common-white": hex("paper"),
				"--palette-primary-main": hex("accent"),
				"--palette-sheet-default-text-color": hex("ink"),
				"--palette-sheet-grid-color": hex("line"),
				"--palette-sheet-grid-separator-color": hex("line"),
				"--palette-sheet-header-background": hex("header"),
				"--palette-sheet-header-border-color": hex("line"),
				"--palette-sheet-header-corner-background": hex("header"),
				"--palette-sheet-header-selected-background": hex("picked"),
				"--palette-sheet-header-selected-color": hex("pickedInk"),
				"--palette-sheet-header-text-color": hex("muted"),
				"--palette-sheet-outline-background-color": `${hex("accent")}1f`,
				"--palette-sheet-outline-color": hex("accent"),
			})) root.style.setProperty(name, value);
			widget.current?.workbook?.refresh();
		};
		paint();
		return subscribeToSnapshotTheme(paint);
	}, [model, root]);

	/** Keeps the toolbar off the active cell: the sheet moves for a cell just picked, the toolbar when the sheet is scrolled. */
	const clearCell = useCallback((picked: boolean) => {
		const bar = toolbar.current;
		const outline = root?.querySelector(".ic-worksheet-cell-outline");
		if (!root || !bar || !outline) return;
		const view = root.getBoundingClientRect();
		const own = outline.getBoundingClientRect();
		const box = bar.getBoundingClientRect();
		const bottom = view.bottom - Number.parseFloat(getComputedStyle(bar).bottom);
		const top = bottom - box.height;
		const under = own.right > box.left - GAP && own.left < box.right + GAP && own.bottom > top - GAP && own.top < bottom + GAP;
		// The sheet's own scroll answers with a check of its own, which finds the cell clear.
		if (under && picked) root.querySelector(".ic-worksheet-wrapper")?.scrollBy({ top: own.bottom + GAP - top });
		bar.style.translate = under && !picked ? `0 ${Math.round(own.top - GAP - bottom)}px` : "";
	}, [root]);
	const scrolled = useRef(0);
	const onScroll = () => {
		cancelAnimationFrame(scrolled.current);
		scrolled.current = requestAnimationFrame(() => clearCell(false));
	};
	useEffect(() => {
		if (pressed.current) return;
		const frame = requestAnimationFrame(() => clearCell(true));
		return () => cancelAnimationFrame(frame);
	}, [clearCell, place]);
	useEffect(() => {
		if (!root) return;
		const observer = new ResizeObserver(() => {
			setPanel(root.clientWidth);
			widget.current?.workbook?.refresh();
			requestAnimationFrame(() => clearCell(true));
		});
		observer.observe(root);
		return () => observer.disconnect();
	}, [clearCell, root]);

	/** Drawing the grid at a new zoom is too slow for every frame of a pinch, so the drawn sheet is scaled until it pauses. */
	useEffect(() => {
		if (!root) return;
		let drawn = 1;
		let zoom: number | null = null;
		let frame = 0;
		let idle: number | undefined;
		const sheet = () => root.querySelector<HTMLElement>(".ic-worksheet-sheet-container");
		const draw = () => {
			if (zoom === null) return;
			const to = zoom;
			drawn = to;
			flushSync(() => widget.current?.workbook?.setZoom(to * 100));
		};
		const scale = () => {
			frame = 0;
			if (zoom === null) return;
			if (zoom < drawn * ZOOM_OUT_LIMIT) draw();
			sheet()?.style.setProperty("transform", `scale(${zoom})`);
		};
		const settle = () => {
			cancelAnimationFrame(frame);
			frame = 0;
			draw();
			zoom = null;
			sheet()?.style.removeProperty("transform");
		};
		const onWheel = (event: WheelEvent) => {
			const on = sheet();
			if (!event.ctrlKey || !on) return;
			event.preventDefault();
			event.stopPropagation();
			if (zoom === null) zoom = drawn = zoomOf(on);
			zoom = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom * wheelZoomFactor(event)));
			frame ||= requestAnimationFrame(scale);
			window.clearTimeout(idle);
			idle = window.setTimeout(settle, ZOOM_IDLE_MS);
		};
		root.addEventListener("wheel", onWheel, { capture: true, passive: false });
		return () => {
			root.removeEventListener("wheel", onWheel, { capture: true });
			cancelAnimationFrame(frame);
			window.clearTimeout(idle);
		};
	}, [root]);

	const grid = useMemo(() => root ? <IronCalc canEdit={!readOnly} model={model.model} ref={widget} rootContainer={root} /> : null, [model, readOnly, root]);

	const eachSelected = (make: (cell: SheetCell | undefined) => SheetCell) => {
		const writes: Omit<TabWrite, "tab">[] = [];
		for (let row = range.top; row <= range.bottom; row += 1) {
			for (let column = range.left; column <= range.right; column += 1) writes.push({ row, column, after: make(tab.cells.get(cellKey(row, column))) });
		}
		writeHere(writes);
	};
	const setLook = (change: CellLook) => eachSelected((each) => ({ input: "", ...each, look: tidyLook({ ...each?.look, ...change }) }));
	const setFormat = (format: string | undefined) => eachSelected((each) => ({ input: "", ...each, format }));
	const shownFormat = cell?.format ?? view.format(index, active.row, active.column);
	const decimals = (by: 1 | -1) => {
		const next = changeDecimals(shownFormat, by);
		if (next) setFormat(next);
	};
	const clear = () => {
		const writes: Omit<TabWrite, "tab">[] = [];
		for (const [key, each] of tab.cells) {
			const row = keyRow(key);
			const column = keyColumn(key);
			if (each.input && row >= range.top && row <= range.bottom && column >= range.left && column <= range.right) writes.push({ row, column, after: { ...each, input: "" } });
		}
		writeHere(writes);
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
		go({ top: to.row, left: to.column, bottom: to.row, right: to.column });
	};

	const dropClip = () => {
		setClip(null);
		press({ key: "Escape" });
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
				const now = view.tabs.find((each) => each.name === clip.tab);
				const places = clip.cells.flatMap((cells, row) => cells.map((_cell, column) => ({ row: clip.range.top + row, column: clip.range.left + column })));
				if (!now || !samePlaces(clip.from, now, places)) {
					dropClip();
					return useUiStore.getState().showGlobalToast(t("artifacts.sheets.changed"), undefined, "error");
				}
				move({ sheet: clip.tab, range: clip.range, toSheet: tab.name, to: { row: to.top, column: to.left } });
				dropClip();
			} else writeHere(pasteClip(clip, to));
			return go(to);
		}
		const rows = readTsv(text);
		const columns = Math.max(...rows.map((row) => row.length));
		const to = pasteRange(range, rows.length, columns);
		if (to.bottom >= MAX_ROWS || to.right >= MAX_COLUMNS) return;
		const writes: Omit<TabWrite, "tab">[] = [];
		for (let row = to.top; row <= to.bottom; row += 1) {
			for (let column = to.left; column <= to.right; column += 1) {
				const pasted = rows[(row - to.top) % rows.length]![(column - to.left) % columns] ?? "";
				writes.push({ row, column, after: { ...tab.cells.get(cellKey(row, column)), input: pasted } });
			}
		}
		writeHere(writes);
		go(to);
	};
	const onClipboard = (event: ClipboardEvent<HTMLTextAreaElement>, kind: "copy" | "cut" | "paste") => {
		event.preventDefault();
		event.stopPropagation();
		if (kind === "paste") return paste(event.clipboardData.getData("text/plain"));
		const rows = Array.from({ length: range.bottom - range.top + 1 }, (_, i) => range.top + i);
		const columns = Array.from({ length: range.right - range.left + 1 }, (_, i) => range.left + i);
		const text = writeTsv(rows.map((row) => columns.map((column) => view.text(index, row, column))));
		event.clipboardData.setData("text/plain", text);
		const cut = kind === "cut" && !readOnly;
		press({ key: "Escape" });
		// The grid draws the line around cells cut when it is told of the cut too.
		if (cut) root?.querySelector(".ic-workbook-container")?.dispatchEvent(new window.ClipboardEvent("cut", { bubbles: true, cancelable: true, clipboardData: new DataTransfer() }));
		setClip({ tab: tab.name, range, cells: rows.map((row) => columns.map((column) => tab.cells.get(cellKey(row, column)))), from: tab, cut, text });
	};

	const history = (redo: boolean) => {
		setClip(null);
		onHistory(redo);
	};
	const toggle = (name: "bold" | "italic" | "strike" | "underline") => setLook({ [name]: !look?.[name] });
	/** Whether the key was a command to the sheet. */
	const command = ({ altKey, key, shiftKey }: KeyboardEvent): boolean => {
		const letter = key.toLowerCase();
		if (GRID_KEYS.has(key) || key === "End" || key === " ") {
			press({ altKey, ctrlKey: true, key, shiftKey });
			return true;
		}
		if (letter === "a") {
			go({ top: 0, left: 0, bottom: Math.max(0, tab.rowCount - 1), right: Math.max(0, tab.columnCount - 1) });
			return true;
		}
		if (readOnly || altKey) return false;
		if (letter === "z") history(shiftKey);
		else if (letter === "y") history(true);
		else if (letter === "b") toggle("bold");
		else if (letter === "i") toggle("italic");
		else if (letter === "u") toggle("underline");
		else if (letter === "x" && shiftKey) toggle("strike");
		else if (letter === "d") {
			if (range.bottom > range.top) writeHere(fillCells(tab, { ...range, bottom: range.top }, range, true));
		} else return false;
		return true;
	};
	const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
		const { altKey, ctrlKey, key, metaKey, nativeEvent, shiftKey } = event;
		if (nativeEvent.isComposing) return;
		const mac = isMacPlatform();
		// AltGr types a character on Windows and Linux, and reads as both keys held.
		const typing = key.length === 1 && (mac ? !metaKey && !ctrlKey : !metaKey && ctrlKey === altKey);
		let taken = true;
		if (key === " " && shiftKey && !ctrlKey && !metaKey) press({ key, shiftKey });
		else if (typing) return;
		else if (mac ? metaKey : ctrlKey) taken = command(event);
		else if (key === "Backspace" || key === "Delete") {
			if (!readOnly) clear();
		} else if (key === "End") go({ top: active.row, left: Math.max(0, tab.columnCount - 1), bottom: active.row, right: Math.max(0, tab.columnCount - 1) });
		else if (key === "Enter" && shiftKey) press({ key: "ArrowUp" });
		else if (key === "Escape" && clip) dropClip();
		else if (GRID_KEYS.has(key)) press({ altKey, key, shiftKey });
		else taken = false;
		if (!taken) return;
		event.preventDefault();
		event.stopPropagation();
	};
	const onInput = (event: FormEvent<HTMLTextAreaElement>) => {
		if ((event.nativeEvent as InputEvent).isComposing) return;
		const text = event.currentTarget.value;
		event.currentTarget.value = "";
		if (text && !readOnly) openCell(text);
	};

	const named = useColorSwatches(content);
	// A sheet cannot draw a colour that is the page's own variable.
	const swatches = useMemo(() => named.map((swatch) => ({ ...swatch, value: swatch.color, token: undefined })), [named]);
	const color = (name: "color" | "fill") => (
		<ColorButton
			clearable
			label={t(name === "color" ? "artifacts.sheets.textColor" : "artifacts.sheets.fillColor")}
			onCancel={() => {
				tryLook(tab.name, range, null);
				refresh();
			}}
			onChange={(picked: string, change: ColorChange) => {
				// Text in the theme's own colour goes on following the theme.
				const css = name === "color" && picked === ink ? "" : picked;
				const few = (range.bottom - range.top + 1) * (range.right - range.left + 1) <= TRY_LIMIT;
				if (few) tryLook(tab.name, range, change.commit ? null : { [name]: css });
				if (change.commit) setLook({ [name]: css });
				refresh();
			}}
			swatches={swatches}
			value={look?.[name] ?? (name === "color" ? ink : null)}
		/>
	);

	type Choice = { label: string; run: () => void; mark?: ReactNode } | null;
	const wide = panel >= WIDE;
	const medium = panel >= MEDIUM;
	const steps: Choice[] = [
		{ label: t("artifacts.sheets.insertRowAbove"), run: () => insert("insertRows", range.top) },
		{ label: t("artifacts.sheets.insertRowBelow"), run: () => insert("insertRows", range.bottom + 1) },
		{ label: t("artifacts.sheets.insertColumnLeft"), run: () => insert("insertColumns", range.left) },
		{ label: t("artifacts.sheets.insertColumnRight"), run: () => insert("insertColumns", range.right + 1) },
		null,
		{ label: t("artifacts.sheets.deleteRows"), run: () => remove("deleteRows") },
		{ label: t("artifacts.sheets.deleteColumns"), run: () => remove("deleteColumns") },
		{ label: t("artifacts.sheets.clear"), run: clear },
	];
	const undo = { label: t("artifacts.sheets.undo"), run: () => history(false), mark: <Undo2 aria-hidden="true" className={icon} /> };
	const redo = { label: t("artifacts.sheets.redo"), run: () => history(true), mark: <Redo2 aria-hidden="true" className={icon} /> };
	const strike = { label: t("markdownEditor.strikethrough"), run: () => toggle("strike"), mark: <Strikethrough aria-hidden="true" className={icon} /> };
	const underline = { label: t("artifacts.slides.tools.underline"), run: () => toggle("underline"), mark: <Underline aria-hidden="true" className={icon} /> };
	const fewer = { label: t("artifacts.sheets.fewerDecimals"), run: () => decimals(-1), mark: <DecimalsArrowLeft aria-hidden="true" className={icon} /> };
	const more = { label: t("artifacts.sheets.moreDecimals"), run: () => decimals(1), mark: <DecimalsArrowRight aria-hidden="true" className={icon} /> };
	const tool = ({ label, mark, run }: NonNullable<Choice>, on?: boolean) => <EditorTool label={label} onClick={run} pressed={on}>{mark}</EditorTool>;
	const tucked: Choice[] = wide ? [] : [undo, redo, null, ...(medium ? [] : [underline]), strike, null, fewer, more, null];

	/** The menu closes and hands the focus back before what was picked in it runs. */
	const onMenuClosed = (event: Event) => {
		event.preventDefault();
		focusGrid();
		afterMenu.current?.();
		afterMenu.current = null;
	};
	const onContextMenu = (event: MouseEvent<HTMLDivElement>) => {
		const { clientX, clientY, currentTarget, target } = event;
		event.stopPropagation();
		if (!(target instanceof Element) || target.closest("textarea, input")) return;
		event.preventDefault();
		const scroller = target.closest(".ic-worksheet-wrapper");
		if (!scroller) return;
		const box = scroller.getBoundingClientRect();
		const zoom = zoomOf(scroller.querySelector(".ic-worksheet-sheet-container")!);
		const x = (clientX - box.left) / zoom;
		const y = (clientY - box.top) / zoom;
		const row = y < COLUMN_NAMES ? null : lineAt(model.model.getRowSizes(index), y - COLUMN_NAMES + scroller.scrollTop / zoom);
		const column = x < ROW_NAMES ? null : lineAt(model.model.getColumnSizes(index), x - ROW_NAMES + scroller.scrollLeft / zoom);
		const to: CellRange = { top: row ?? 0, bottom: row ?? MAX_ROWS - 1, left: column ?? 0, right: column ?? MAX_COLUMNS - 1 };
		const inside = to.top >= selected.top && to.bottom <= selected.bottom && to.left >= selected.left && to.right <= selected.right;
		if (!inside) go(to);
		// The grid would stop the event here: the app's own menu is around it.
		currentTarget.parentElement?.dispatchEvent(new window.MouseEvent("contextmenu", { bubbles: true, cancelable: true, button: 2, clientX, clientY }));
	};
	const menuItem = (label: string, run: () => void) => <ContextMenuItem key={label} onSelect={() => { afterMenu.current = run; }}>{label}</ContextMenuItem>;

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			<ContextMenu>
				<ContextMenuTrigger asChild>
					<div className="min-h-0 flex-1">
						<div
							className="sheet-view relative h-full overflow-hidden"
							onBlurCapture={(event) => {
								// Leaving the window is not leaving the cell.
								if (document.activeElement === event.target) event.stopPropagation();
							}}
							onContextMenuCapture={onContextMenu}
							onFocusCapture={(event) => {
								const { target } = event;
								if (target.matches(".ic-workbook-container")) queueMicrotask(() => focusGrid());
								const opened = target.matches(".ic-editor-container textarea");
								if (opened) openedOn.current = { ...(openedOn.current ?? { tabs: view.tabs, index, at: active }), field: target as Element as HTMLTextAreaElement };
								else {
									if (openedOn.current) discardUnsaved();
									openedOn.current = null;
									refused.current = false;
								}
								setEditing(opened);
							}}
							onKeyDownCapture={(event) => {
								if (!(event.target as Element).matches(".ic-editor-container textarea")) return;
								byKey.current = true;
								setTimeout(() => { byKey.current = false; });
							}}
							onPointerDownCapture={() => { pressed.current = true; }}
							onPointerUpCapture={() => {
								pressed.current = false;
								requestAnimationFrame(() => clearCell(true));
							}}
							onScrollCapture={onScroll}
							ref={setRoot}
							style={{ "--sheet-hint": JSON.stringify(readOnly || editing || cell?.input ? "" : t("artifacts.sheets.hint")) } as CSSProperties}
						>
							{grid}
							<input
								aria-label={t("artifacts.sheets.goTo")}
								autoComplete="off"
								className="sheet-view__place absolute left-2 rounded-(--radius-control) bg-transparent px-2 text-xs text-muted-foreground tabular-nums outline-none hover:bg-interactive-hover focus:bg-input/50 focus:text-foreground"
								defaultValue={rangeName(selected.bottom === selected.top && selected.right === selected.left ? selected : range)}
								key={`${tab.name} ${rangeName(range)}`}
								onFocus={(event) => event.target.select()}
								onKeyDown={(event) => {
									if (event.nativeEvent.isComposing || (event.key !== "Enter" && event.key !== "Escape")) return;
									event.preventDefault();
									event.stopPropagation();
									const to = event.key === "Enter" ? readRange(event.currentTarget.value) : null;
									event.currentTarget.value = rangeName(range);
									focusGrid();
									if (to) go(to);
								}}
								spellCheck={false}
							/>
							<textarea
								aria-description={view.text(index, active.row, active.column)}
								aria-label={t("artifacts.sheets.cell", { cell: cellName(active), sheet: tab.name })}
								autoCapitalize="off"
								autoComplete="off"
								autoCorrect="off"
								className={cn("pointer-events-none absolute z-10 resize-none overflow-hidden bg-background px-1 text-control text-foreground outline-none", !composing && "opacity-0")}
								onCompositionEnd={(event) => {
									setComposing(null);
									event.currentTarget.value = "";
									if (event.data && !readOnly) openCell(event.data);
								}}
								onCompositionStart={() => {
									const own = root?.querySelector(".ic-worksheet-cell-outline")?.getBoundingClientRect();
									const box = root?.getBoundingClientRect();
									if (own && box) setComposing({ left: own.left - box.left, top: own.top - box.top, width: own.width, height: own.height });
								}}
								onCopy={(event) => onClipboard(event, "copy")}
								onCut={(event) => onClipboard(event, "cut")}
								onInput={onInput}
								onKeyDown={onKeyDown}
								onPaste={(event) => onClipboard(event, "paste")}
								readOnly={readOnly}
								ref={keys}
								spellCheck={false}
								// oxlint-disable-next-line shadcn/no-inline-styles -- the box typed text composes in lies on the active cell, measured on the grid
								style={composing ?? { left: 0, top: 0, width: 1, height: 1 }}
							/>
							{readOnly ? null : (
								<div
									aria-label={t("artifacts.sheets.tools")}
									className="editor-surface sheet-view__tools absolute z-20 flex items-center gap-0.5 rounded-(--radius-overlay) border p-1 shadow-(--shadow-popover)"
									onContextMenu={(event) => event.stopPropagation()}
									// A tool used with the pointer leaves the keys to the sheet.
									onFocus={(event) => { if (event.currentTarget.contains(event.target) && !event.target.matches(":focus-visible")) focusGrid(); }}
									ref={toolbar}
									role="toolbar"
								>
									{wide ? <>{tool(undo)}{tool(redo)}<EditorToolDivider /></> : null}
									<EditorTool label={t("artifacts.slides.tools.bold")} onClick={() => toggle("bold")} pressed={Boolean(look?.bold)}><Bold aria-hidden="true" className={icon} /></EditorTool>
									<EditorTool label={t("artifacts.slides.tools.italic")} onClick={() => toggle("italic")} pressed={Boolean(look?.italic)}><Italic aria-hidden="true" className={icon} /></EditorTool>
									{medium ? tool(underline, Boolean(look?.underline)) : null}
									{wide ? tool(strike, Boolean(look?.strike)) : null}
									<IconChoice<CellAlign>
										label={t("artifacts.slides.tools.align")}
										// The current one again goes back to how the value aligns itself.
										onPick={(align) => setLook({ align: look?.align === align ? undefined : align })}
										options={[
											{ value: "left", icon: <TextAlignStart aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.alignLeft") },
											{ value: "center", icon: <TextAlignCenter aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.alignCenter") },
											{ value: "right", icon: <TextAlignEnd aria-hidden="true" className={icon} />, label: t("artifacts.slides.tools.alignRight") },
										]}
										value={look?.align ?? null}
									/>
									{medium ? <EditorToolDivider /> : null}
									{color("color")}
									{color("fill")}
									{medium ? <EditorToolDivider /> : null}
									<DropdownMenu>
										<DropdownMenuTrigger asChild>
											<EditorTool label={t("artifacts.sheets.format")} menu text={t(`artifacts.sheets.formats.${formatKind(shownFormat)}`)} />
										</DropdownMenuTrigger>
										<DropdownMenuContent align="start" onCloseAutoFocus={onMenuClosed} side="top">
											<DropdownMenuRadioGroup onValueChange={(kind) => setFormat(FORMATS[kind as FormatKind])} value={formatKind(shownFormat)}>
												{FORMAT_KINDS.map((kind) => <DropdownMenuRadioItem key={kind} value={kind}>{t(`artifacts.sheets.formats.${kind}`)}</DropdownMenuRadioItem>)}
											</DropdownMenuRadioGroup>
										</DropdownMenuContent>
									</DropdownMenu>
									{wide ? <>{tool(fewer)}{tool(more)}<EditorToolDivider /></> : null}
									<DropdownMenu>
										<DropdownMenuTrigger asChild>
											<EditorTool label={t("files.moreFileActions")}><MoreHorizontal aria-hidden="true" className={icon} /></EditorTool>
										</DropdownMenuTrigger>
										<DropdownMenuContent align="end" onCloseAutoFocus={onMenuClosed} side="top">
											{[...tucked, ...steps].map((each, at) => each
												? <DropdownMenuItem key={each.label} onSelect={() => { afterMenu.current = each.run; }}>{each.mark}{each.label}</DropdownMenuItem>
												: <DropdownMenuSeparator key={`line-${at}`} />)}
										</DropdownMenuContent>
									</DropdownMenu>
								</div>
							)}
						</div>
					</div>
				</ContextMenuTrigger>
				<ContextMenuContent onCloseAutoFocus={onMenuClosed}>
					{readOnly ? null : menuItem(t("artifacts.sheets.cut"), () => document.execCommand("cut"))}
					{menuItem(t("artifacts.sheets.copy"), () => document.execCommand("copy"))}
					{readOnly ? null : (
						<>
							{menuItem(t("artifacts.sheets.paste"), () => void aoBridge.clipboard.readText().then(paste, () => undefined))}
							<ContextMenuSeparator />
							{steps.map((each, at) => each ? menuItem(each.label, each.run) : <ContextMenuSeparator key={`line-${at}`} />)}
						</>
					)}
				</ContextMenuContent>
			</ContextMenu>
			<SheetTabs
				focusGrid={focusGrid}
				names={view.tabs.map((each) => each.name)}
				onHandover={registerHandover}
				onPick={(name) => {
					focusGrid();
					openTab(view.tabs.findIndex((each) => each.name === name));
				}}
				onStep={readOnly ? undefined : (made) => {
					const count = view.tabs.length;
					focusGrid();
					if (!makeStep(made)) return;
					if (made.kind === "addTab") openTab(count);
					else if (made.kind === "deleteTab") {
						const at = view.tabs.findIndex((each) => each.name === made.tab);
						openTab(index > at || index === count - 1 ? Math.max(0, index - 1) : index);
					}
				}}
				picked={tab.name}
			/>
		</div>
	);
}

/** The worksheets, under the grid: a new one, a list of all, and a tab for each, which a double press renames. */
function SheetTabs({ focusGrid, names, onHandover, onPick, onStep, picked }: { focusGrid: () => void; names: readonly string[]; onHandover: ArtifactPageEdits["registerHandover"]; onPick: (name: string) => void; onStep?: (step: SheetStep) => void; picked: string }) {
	const { t } = useTranslation();
	const [renaming, setRenaming] = useState<string | null>(null);
	const startRename = useRef<string | null>(null);
	const current = useRef<HTMLDivElement>(null);
	useEffect(() => { current.current?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [picked]);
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
	const renameBox = useRef<HTMLInputElement>(null);
	const saveName = () => {
		if (renaming !== null && renameBox.current) rename(renaming, renameBox.current.value);
	};
	const handOver = useRef(saveName);
	useLayoutEffect(() => { handOver.current = saveName; });
	const editable = onStep !== undefined;
	useLayoutEffect(() => editable ? onHandover(() => handOver.current()) : undefined, [editable, onHandover]);
	const onMenuClosed = (event: Event) => {
		event.preventDefault();
		if (startRename.current === null) return focusGrid();
		setRenaming(startRename.current);
		startRename.current = null;
	};
	if (!onStep && names.length < 2) return null;
	return (
		<div className="flex h-9 shrink-0 items-stretch border-t border-border bg-background">
			<div className="flex shrink-0 items-center gap-0.5 px-1.5">
				{onStep ? <EditorTool label={t("artifacts.sheets.addSheet")} onClick={add}><Plus aria-hidden="true" className={icon} /></EditorTool> : null}
				<DropdownMenu>
					<DropdownMenuTrigger asChild>
						<EditorTool label={t("artifacts.sheets.allSheets")} menu><List aria-hidden="true" className={icon} /></EditorTool>
					</DropdownMenuTrigger>
					<DropdownMenuContent align="start" onCloseAutoFocus={onMenuClosed} side="top">
						<DropdownMenuRadioGroup onValueChange={onPick} value={picked}>
							{names.map((name) => <DropdownMenuRadioItem key={name} value={name}>{name}</DropdownMenuRadioItem>)}
						</DropdownMenuRadioGroup>
					</DropdownMenuContent>
				</DropdownMenu>
			</div>
			<div aria-label={t("artifacts.sheets.sheets")} className="flex min-w-0 flex-1 items-stretch overflow-x-auto scrollbar-none" role="tablist">
				{names.map((name) => name === renaming ? (
					<input
						aria-label={t("artifacts.sheets.newName")}
						autoFocus
						className="field-sizing-content my-1 min-w-16 rounded-(--radius-control) bg-input/50 px-2 text-xs text-foreground outline-none"
						defaultValue={name}
						key={name}
						maxLength={31}
						onBlur={(event) => rename(name, event.target.value)}
						onFocus={(event) => event.target.select()}
						onKeyDown={(event) => {
							if (event.nativeEvent.isComposing) return;
							if (event.key !== "Enter" && event.key !== "Escape") return;
							event.preventDefault();
							event.stopPropagation();
							if (event.key === "Escape") event.currentTarget.value = name;
							// Leaving the box is what renames, once.
							event.currentTarget.blur();
							focusGrid();
						}}
						ref={renameBox}
					/>
				) : (
					<ContextMenu key={name}>
						<ContextMenuTrigger asChild disabled={!onStep}>
							<div className={cn("flex shrink-0 items-center border-r border-border first:border-l", name === picked && "bg-interactive-hover")} ref={name === picked ? current : undefined}>
								<Pressable
									aria-selected={name === picked}
									className={cn("h-full px-3 text-xs text-muted-foreground hover:text-foreground", name === picked && "text-foreground", name === picked && onStep && "pr-1")}
									onClick={() => onPick(name)}
									onDoubleClick={onStep ? () => setRenaming(name) : undefined}
									role="tab"
								>
									{name}
								</Pressable>
								{name === picked && onStep ? (
									<DropdownMenu>
										<DropdownMenuTrigger asChild>
											<Pressable aria-label={t("files.moreFileActions")} className="flex h-full items-center pr-2 pl-1 text-muted-foreground hover:text-foreground"><ChevronDown aria-hidden="true" className="size-icon-xs" /></Pressable>
										</DropdownMenuTrigger>
										<DropdownMenuContent align="end" onCloseAutoFocus={onMenuClosed} side="top">
											<DropdownMenuItem onSelect={() => { startRename.current = name; }}>{t("shell.rename")}</DropdownMenuItem>
											<DropdownMenuItem disabled={names.length < 2} onSelect={() => onStep({ kind: "deleteTab", tab: name })}>{t("artifacts.slides.delete")}</DropdownMenuItem>
										</DropdownMenuContent>
									</DropdownMenu>
								) : null}
							</div>
						</ContextMenuTrigger>
						<ContextMenuContent onCloseAutoFocus={onMenuClosed}>
							<ContextMenuItem onSelect={() => { startRename.current = name; }}>{t("shell.rename")}</ContextMenuItem>
							<ContextMenuItem disabled={names.length < 2} onSelect={() => onStep?.({ kind: "deleteTab", tab: name })}>{t("artifacts.slides.delete")}</ContextMenuItem>
						</ContextMenuContent>
					</ContextMenu>
				))}
			</div>
		</div>
	);
}
