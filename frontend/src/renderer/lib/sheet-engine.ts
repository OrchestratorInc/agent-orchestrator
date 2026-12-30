import type { Model } from "@ironcalc/wasm";
import { cellKey, keyColumn, keyRow, readSheetTabs, type CellResult, type SheetCell, type SheetStep, type SheetTab } from "./sheet-file";
import { isFormula } from "./sheet-formulas";

type Library = typeof import("@ironcalc/wasm");
export type ValueKind = "number" | "text" | "boolean" | "error";

const GENERAL = "general";

let library: Promise<Library> | undefined;

/** The formula engine, loaded the first time a sheet opens. */
export function loadSheetLibrary(): Promise<Library> {
	library ??= (async () => {
		const [loaded, wasm] = await Promise.all([import("@ironcalc/wasm"), import("@ironcalc/wasm/wasm_bg.wasm?url")]);
		await loaded.default({ module_or_path: wasm.default });
		return loaded;
	})();
	library.catch(() => { library = undefined; });
	return library;
}

/** A workbook the engine calculates. Rows, columns and sheets count from 0 here, rows and columns from 1 in the engine. */
export class SheetEngine {
	private readonly model: Model;

	/** Throws when the engine refuses a sheet, such as for its name. */
	constructor({ Model: EngineModel }: Library, tabs: readonly SheetTab[]) {
		this.model = new EngineModel("Workbook", "en", Intl.DateTimeFormat().resolvedOptions().timeZone, "en");
		try {
			this.model.pauseEvaluation();
			for (let i = 1; i < tabs.length; i += 1) this.model.newSheet();
			// Through names nobody uses: one sheet's own may be another's default until it is renamed.
			tabs.forEach((_, i) => this.model.renameSheet(i, `~${i}`));
			tabs.forEach((tab, i) => this.model.renameSheet(i, tab.name));
			tabs.forEach((tab, i) => {
				for (const [key, cell] of tab.cells) this.write(i, keyRow(key), keyColumn(key), cell, false);
			});
			this.model.flushSendQueue();
			this.model.evaluate();
		} catch (error) {
			this.model.free();
			throw error;
		}
	}

	private write(tab: number, row: number, column: number, cell: SheetCell | undefined, used: boolean) {
		const area = { sheet: tab, row: row + 1, column: column + 1, width: 1, height: 1 };
		// A cell typed over keeps the format the engine read from its last value, such as a percent.
		if (used) this.model.updateRangeStyle(area, "num_fmt", GENERAL);
		const input = cell?.input ?? "";
		try {
			this.model.setUserInput(tab, row + 1, column + 1, input);
		} catch {
			this.model.setUserInput(tab, row + 1, column + 1, `'${input}`);
		}
		if (!cell?.format) return;
		try {
			this.model.updateRangeStyle(area, "num_fmt", cell.format);
		} catch {
			// A format the engine cannot read leaves the value as it is.
		}
	}

	setCell(tab: number, row: number, column: number, cell: SheetCell | undefined) {
		this.write(tab, row, column, cell, true);
	}

	evaluate() {
		this.model.flushSendQueue();
		this.model.evaluate();
	}

	text(tab: number, row: number, column: number): string {
		return this.model.getFormattedCellValue(tab, row + 1, column + 1);
	}

	kind(tab: number, row: number, column: number): ValueKind {
		const type = this.model.getCellType(tab, row + 1, column + 1);
		return type === 2 ? "text" : type === 4 ? "boolean" : type === 16 ? "error" : "number";
	}

	format(tab: number, row: number, column: number): string {
		return this.model.getCellStyle(tab, row + 1, column + 1).style.num_fmt;
	}

	/** Every formula as the engine writes it, by sheet and cell. */
	formulas(tabs: readonly SheetTab[]): Map<number, string>[] {
		return tabs.map((tab, i) => {
			const found = new Map<number, string>();
			for (const [key, cell] of tab.cells) {
				if (isFormula(cell.input)) found.set(key, this.model.getCellContent(i, keyRow(key) + 1, keyColumn(key) + 1));
			}
			return found;
		});
	}

	/** Throws when the engine refuses the step. `tab` is the sheet's place among `count`. */
	step(step: SheetStep, tab: number, count: number) {
		switch (step.kind) {
			case "insertRows": return this.model.insertRows(tab, step.at + 1, step.count);
			case "deleteRows": return this.model.deleteRows(tab, step.at + 1, step.count);
			case "insertColumns": return this.model.insertColumns(tab, step.at + 1, step.count);
			case "deleteColumns": return this.model.deleteColumns(tab, step.at + 1, step.count);
			case "addTab":
				this.model.newSheet();
				return this.model.renameSheet(count, step.tab);
			case "renameTab": return this.model.renameSheet(tab, step.name);
			case "deleteTab": return this.model.deleteSheet(tab);
			case "width": return undefined;
		}
	}

	/** The formulas whose result is not what the file shows, with the result. */
	staleResults(tabs: readonly SheetTab[]): { tab: string; cells: CellResult[] }[] {
		return tabs.flatMap((tab, i) => {
			const cells: CellResult[] = [];
			for (const [key, cell] of tab.cells) {
				if (!isFormula(cell.input)) continue;
				const row = keyRow(key);
				const column = keyColumn(key);
				const text = this.text(i, row, column);
				if (tab.results.get(cellKey(row, column)) !== text) cells.push({ row, column, text });
			}
			return cells.length ? [{ tab: tab.name, cells }] : [];
		});
	}

	free() {
		this.model.free();
	}
}

export type Book = { tabs: SheetTab[]; engine: SheetEngine };

/** The file as a workbook, or null when its tables are not plain grids or the engine refuses them. */
export function openBook(library: Library, source: string): Book | null {
	const tabs = readSheetTabs(source);
	if (!tabs) return null;
	try {
		return { tabs, engine: new SheetEngine(library, tabs) };
	} catch {
		return null;
	}
}
