import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { loadSheetLibrary, openBook, type Book } from "../lib/sheet-engine";
import { writeTsv, type CellWrite } from "../lib/sheet-fill";
import { SheetModel } from "../lib/sheet-model";
import { applySheetChange, cellKey, keepsPlaces, keyColumn, keyRow, sameCell, stepCells, stepTab, type CellEdit, type CellLook, type SheetCell, type SheetChange, type SheetStep, type SheetTab } from "../lib/sheet-file";
import { followMove, isFormula, type CellMove, type CellRange } from "../lib/sheet-formulas";
import { useUiStore } from "../stores/ui-store";
import type { ArtifactPageEdits } from "./useArtifactPageEdits";

type Library = Awaited<ReturnType<typeof loadSheetLibrary>>;
export type TabWrite = CellWrite & { tab: string };

/** The source with every formula's result worked out afresh and written beside it. */
function withResults(library: Library, source: string): string | null {
	const book = openBook(library, source);
	if (!book) return null;
	try {
		return applySheetChange(source, { cells: [], results: book.engine.staleResults(book.tabs) });
	} finally {
		book.engine.free();
	}
}

const isBlank = (cell: SheetCell | undefined) => sameCell(cell, undefined);

/** Puts the cells into the workbook shown, and what they were, by sheet. */
function writeCells({ tabs, engine }: Book, writes: readonly TabWrite[]): SheetChange["cells"] {
	const edits = new Map<string, CellEdit[]>();
	for (const { tab: name, row, column, after } of writes) {
		const at = tabs.findIndex((tab) => tab.name === name);
		const tab = tabs[at];
		if (!tab) continue;
		const key = cellKey(row, column);
		const before = tab.cells.get(key);
		if (sameCell(before, after)) continue;
		if (after && !isBlank(after)) {
			tab.cells.set(key, after);
			tab.rowCount = Math.max(tab.rowCount, row + 1);
			tab.columnCount = Math.max(tab.columnCount, column + 1);
		} else tab.cells.delete(key);
		// Its result is written again with it, also when it comes to the same.
		if (before?.input !== after?.input) tab.results.delete(key);
		if (before?.input !== after?.input || before?.format !== after?.format) engine.setCell(at, row, column, after);
		if (before?.look !== after?.look) engine.setLook({ tab: at, row, column, width: 1, height: 1 }, after?.look);
		const list = edits.get(name) ?? [];
		list.push({ row, column, before, after });
		edits.set(name, list);
	}
	return Array.from(edits, ([tab, list]) => ({ tab, edits: list }));
}

function keepResults(tabs: readonly SheetTab[], results: SheetChange["results"]) {
	for (const { tab, cells } of results) {
		const shown = tabs.find((each) => each.name === tab)?.results;
		for (const { row, column, text } of cells) shown?.set(cellKey(row, column), text);
	}
}

/** Makes the step, and the formulas it rewrites as edits to the cells as they are placed after it. */
function takeStep(book: Book, step: SheetStep): SheetChange["cells"] {
	const { engine, tabs } = book;
	const at = tabs.findIndex((tab) => tab.name === step.tab);
	if (step.kind === "width" || step.kind === "height") {
		engine.step(step, at, tabs.length);
		tabs[at] = stepTab(tabs[at]!, step);
		return [];
	}
	const before = engine.formulas(tabs);
	engine.step(step, at, tabs.length);
	if (step.kind === "addTab") {
		tabs.push({ name: step.tab, cells: new Map(), results: new Map(), widths: new Map(), heights: new Map(), rowCount: 1, columnCount: 1 });
		return [];
	}
	if (step.kind === "deleteTab") {
		tabs.splice(at, 1);
		before.splice(at, 1);
	} else {
		tabs[at] = step.kind === "renameTab" ? { ...tabs[at]!, name: step.name } : stepTab(tabs[at]!, step);
		before[at] = stepCells(step, before[at]!);
	}
	const after = engine.formulas(tabs);
	return tabs.flatMap((tab, i) => {
		const edits: CellEdit[] = [];
		for (const [key, input] of after[i]!) {
			const cell = tab.cells.get(key)!;
			if (before[i]!.get(key) === input) continue;
			const next = { ...cell, input };
			tab.cells.set(key, next);
			tab.results.delete(key);
			edits.push({ row: keyRow(key), column: keyColumn(key), before: cell, after: next });
		}
		return edits.length ? [{ tab: tab.name, edits }] : [];
	});
}

const applyAll = (source: string, changes: readonly SheetChange[]) =>
	changes.reduce<string | null>((next, each) => next === null ? null : applySheetChange(next, each), source);

/** The text the changes put in cells, a line for each row: the grid goes back to the file when they are refused. */
function typedIn(changes: readonly SheetChange[]): string {
	const rows = new Map<string, string[]>();
	for (const { edits, tab } of changes.flatMap((each) => each.cells)) {
		for (const { after, before, row } of edits) {
			if (!after?.input || after.input === before?.input) continue;
			const key = `${tab}\n${row}`;
			const line = rows.get(key);
			if (line) line.push(after.input);
			else rows.set(key, [after.input]);
		}
	}
	return writeTsv([...rows.values()]);
}

export interface SheetView {
	tabs: readonly SheetTab[];
	text: (tab: number, row: number, column: number) => string;
	format: (tab: number, row: number, column: number) => string;
}

/**
 * A spreadsheet file as a workbook to edit. A change shows at once and is then
 * written into the file on its own; whenever the file is not what is shown (the
 * agent wrote it, an undo, a change refused), the workbook is read from it again.
 * A change that could not be written stays shown, and is written with the next one.
 */
export function useSheetEditor({ change, content, discardUnsaved, keepUnsaved, stepHistory, tellLost }: Pick<ArtifactPageEdits, "change" | "content" | "discardUnsaved" | "keepUnsaved" | "stepHistory" | "tellLost">) {
	const { t } = useTranslation();
	const [library, setLibrary] = useState<Library | null>(null);
	const [failed, setFailed] = useState(false);
	const [view, setView] = useState<SheetView | null>(null);
	const [settled, setSettled] = useState(0);
	const [model] = useState(() => new SheetModel());
	const book = useRef<Book | null>(null);
	// The source the workbook shown was made from, with every change saved since; null when it must be read again.
	const synced = useRef<string | null>(null);
	// The source with the rows and columns the workbook shown has, without what the agent has written since.
	const base = useRef<string | null>(null);
	const waiting = useRef(0);
	// The changes shown that could not be written, in order, and the message that says so.
	const unsaved = useRef<SheetChange[]>([]);
	const told = useRef(0);
	const open = useRef(false);
	const retry = useRef<() => void>(() => undefined);

	useEffect(() => {
		let current = true;
		loadSheetLibrary().then((loaded) => { if (current) setLibrary(loaded); }, () => { if (current) setFailed(true); });
		return () => { current = false; };
	}, []);

	const show = useCallback(() => {
		const shown = book.current;
		if (!shown) return setView(null);
		const { engine } = shown;
		setView({
			// New maps: the cells are written in place, and a render tells a change by identity.
			tabs: shown.tabs.map((tab) => ({ ...tab, cells: new Map(tab.cells) })),
			text: (tab, row, column) => book.current === shown ? engine.text(tab, row, column) : "",
			format: (tab, row, column) => book.current === shown ? engine.format(tab, row, column) : "general",
		});
	}, []);

	/** Writes the change, after any that could not be written before; without one, tries those again. */
	const save = useCallback((made?: SheetChange) => {
		if (!library) return;
		waiting.current += 1;
		let saved: string | null = null;
		let onShown = false;
		const all = () => made ? [...unsaved.current, made] : unsaved.current;
		const settle = (kept: boolean) => {
			const changes = all();
			synced.current = kept && onShown ? saved : null;
			if (kept) base.current = onShown ? saved : base.current && applyAll(base.current, changes.map((each) => ({ ...each, results: [] })));
			// What was changed after a step that was not made is placed as if it had been.
			else if (changes.some((each) => each.step)) base.current = null;
			if (unsaved.current.length) discardUnsaved();
			unsaved.current = [];
			useUiStore.getState().dismissGlobalToast(told.current);
			waiting.current -= 1;
			setSettled((count) => count + 1);
		};
		change({
			rebase: "adopt",
			shown: () => true,
			apply: (source) => {
				const changes = all();
				onShown = source === synced.current;
				// Rows, columns and sheets are changed by their place, which a newer file may have moved.
				if (!onShown && (changes.some((each) => each.step) || base.current === null || !keepsPlaces(base.current, source, changes.flatMap((each) => each.cells)))) return saved = null;
				const next = applyAll(source, onShown ? changes : changes.map((each) => ({ ...each, results: [] })));
				return saved = next === null || onShown ? next : withResults(library, next);
			},
			quiet: true,
			onSaved: () => settle(true),
			onRefused: () => {
				const typed = typedIn(all());
				settle(false);
				tellLost(t("artifacts.sheets.changed"), undefined, typed);
			},
			onFailed: (error?: unknown) => {
				const body = error instanceof Error ? error.message : undefined;
				if (!open.current) {
					const typed = typedIn(all());
					settle(false);
					return tellLost(t("artifacts.editText.failed"), body, typed);
				}
				unsaved.current = all();
				waiting.current -= 1;
				keepUnsaved();
				const ui = useUiStore.getState();
				ui.dismissGlobalToast(told.current);
				ui.showGlobalToast(t("artifacts.editText.failed"), body, { action: { label: t("files.retry"), run: () => retry.current() }, durationMs: 0, tone: "error" });
				told.current = useUiStore.getState().globalToastSequence;
			},
		});
	}, [change, discardUnsaved, keepUnsaved, library, t, tellLost]);

	useLayoutEffect(() => {
		retry.current = () => { if (unsaved.current.length && !waiting.current) save(); };
	}, [save]);

	useEffect(() => {
		if (!library || content === null || waiting.current > 0) return;
		if (unsaved.current.length) return retry.current();
		if (content === synced.current && book.current) return;
		const next = openBook(library, content);
		model.show(next?.engine ?? null);
		book.current?.engine.free();
		book.current = next;
		synced.current = content;
		base.current = next && content;
		setFailed(next === null);
		show();
	}, [content, library, model, settled, show]);

	useEffect(() => {
		open.current = true;
		return () => {
			open.current = false;
			retry.current();
			model.show(null);
			book.current?.engine.free();
			book.current = null;
		};
	}, [model]);

	const commit = useCallback((make: (book: Book) => Omit<SheetChange, "results"> | null): boolean => {
		const shown = book.current;
		if (!shown) return false;
		let made: Omit<SheetChange, "results"> | null;
		try {
			made = make(shown);
		} catch {
			synced.current = null;
			setSettled((count) => count + 1);
			useUiStore.getState().showGlobalToast(t("artifacts.sheets.refused"), undefined, "error");
			return false;
		}
		if (!made || (!made.step && !made.cells.length)) return false;
		shown.engine.evaluate();
		const results = shown.engine.staleResults(shown.tabs);
		keepResults(shown.tabs, results);
		save({ ...made, results });
		show();
		return true;
	}, [save, show, t]);

	const write = useCallback((writes: readonly TabWrite[]) => commit((shown) => ({ cells: writeCells(shown, writes) })), [commit]);

	const step = useCallback((made: SheetStep) => commit((shown) => ({ step: made, cells: takeStep(shown, made) })), [commit]);

	/** Cells cut and put elsewhere: every formula that pointed at them follows. */
	const move = useCallback((moved: CellMove) => commit((shown) => {
		const { range, sheet, to, toSheet } = moved;
		const from = shown.tabs.find((tab) => tab.name === sheet);
		if (!from || !shown.tabs.some((tab) => tab.name === toSheet)) return null;
		const writes = new Map<string, TabWrite>();
		const put = (tab: string, row: number, column: number, after: SheetCell | undefined) => writes.set(`${tab}\n${row}:${column}`, { tab, row, column, after });
		for (const tab of shown.tabs) {
			for (const [key, cell] of tab.cells) {
				if (!isFormula(cell.input)) continue;
				const input = followMove(cell.input, tab.name, tab.name, moved);
				if (input !== cell.input) put(tab.name, keyRow(key), keyColumn(key), { ...cell, input });
			}
		}
		for (let row = range.top; row <= range.bottom; row += 1) for (let column = range.left; column <= range.right; column += 1) put(sheet, row, column, undefined);
		for (let row = range.top; row <= range.bottom; row += 1) {
			for (let column = range.left; column <= range.right; column += 1) {
				const cell = from.cells.get(cellKey(row, column));
				put(toSheet, to.row + row - range.top, to.column + column - range.left, cell && isFormula(cell.input) ? { ...cell, input: followMove(cell.input, sheet, toSheet, moved) } : cell);
			}
		}
		return { cells: writeCells(shown, [...writes.values()]) };
	}), [commit]);

	/** Shows a look on the cells while it is being chosen, or what they have again. Nothing is saved. */
	const tryLook = useCallback((name: string, { top, left, bottom, right }: CellRange, look: CellLook | null) => {
		const at = book.current?.tabs.findIndex((tab) => tab.name === name) ?? -1;
		const shown = book.current;
		if (!shown || at < 0) return;
		for (let row = top; row <= bottom; row += 1) {
			for (let column = left; column <= right; column += 1) {
				shown.engine.setLook({ tab: at, row, column, width: 1, height: 1 }, { ...shown.tabs[at]!.cells.get(cellKey(row, column))?.look, ...look });
			}
		}
	}, []);

	const history = useCallback((redo: boolean) => {
		retry.current();
		stepHistory(redo);
	}, [stepHistory]);

	/** The open cell has nothing of its own left to save; a change that could not be written still has. */
	const discardOpen = useCallback(() => { if (!unsaved.current.length) discardUnsaved(); }, [discardUnsaved]);

	return useMemo(() => ({ discardUnsaved: discardOpen, failed, history, model, move, step, tryLook, view, write }), [discardOpen, failed, history, model, move, step, tryLook, view, write]);
}
