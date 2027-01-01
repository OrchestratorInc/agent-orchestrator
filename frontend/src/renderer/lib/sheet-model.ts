import type { CellsBlock, Model } from "@ironcalc/wasm";
import { cellColors, type SheetColors } from "./sheet-colors";
import type { SheetEngine } from "./sheet-engine";
import type { CellAt, CellRange } from "./sheet-formulas";

export type SheetPlace = { index: number; active: CellAt; range: CellRange };

/** What a person does in the grid itself. Rows, columns and sheets count from 0. */
export type SheetActions = {
	fill: (tab: number, from: CellRange, to: CellRange) => void;
	input: (tab: number, at: CellAt, text: string) => void;
	inputAt: (tab: number, at: CellAt) => string;
	resizeColumns: (tab: number, from: number, to: number, width: number) => void;
	resizeRows: (tab: number, from: number, to: number, height: number) => void;
};

type Area = Parameters<Model["autoFillRows"]>[0];

const READS = /^(get|is|can|check|format|parse|resolve|cycle|copyToClipboard)/;
const MOVES = /^(onArrow|onExpand|onNavigate|onPage|onArea|setSelected|setTopLeft|setWindow)/;
const FIRST: SheetPlace = { index: 0, active: { row: 0, column: 0 }, range: { top: 0, left: 0, bottom: 0, right: 0 } };

const rangeOf = ({ row, column, width, height }: Area): CellRange => ({ top: row - 1, left: column - 1, bottom: row + height - 2, right: column + width - 2 });
const samePlace = (a: SheetPlace, b: SheetPlace) => a.index === b.index && a.active.row === b.active.row && a.active.column === b.active.column
	&& a.range.top === b.range.top && a.range.left === b.range.left && a.range.bottom === b.range.bottom && a.range.right === b.range.right;

/**
 * The workbook as the grid sees it: one object for as long as the file is open,
 * whichever engine is behind it. The grid reads and moves about in the engine;
 * what it would change goes to `actions`, which write the file, and anything
 * the file cannot hold does nothing.
 */
export class SheetModel {
	readonly model: Model;
	actions: SheetActions | null = null;
	private colors: SheetColors | null = null;
	private readonly mixed = new Map<string, ReturnType<typeof cellColors>>();
	private engine: SheetEngine | null = null;
	private place = FIRST;
	private telling = false;
	private readonly listeners = new Set<() => void>();
	private readonly bound = new Map<string, unknown>();

	constructor() {
		const own: Partial<Model> = {
			getCellContent: (sheet, row, column) => this.actions?.inputAt(sheet, { row: row - 1, column: column - 1 }) ?? "",
			getCellsBlock: (...at) => this.withColors(this.engine!.model.getCellsBlock(...at)),
			setUserInput: (sheet, row, column, text) => this.actions?.input(sheet, { row: row - 1, column: column - 1 }, text),
			setColumnsWidth: (sheet, from, to, width) => this.actions?.resizeColumns(sheet, from - 1, to - 1, width),
			setRowsHeight: (sheet, from, to, height) => this.actions?.resizeRows(sheet, from - 1, to - 1, height),
			autoFillRows: (area, to) => this.fill(area, (from) => to - 1 < from.top ? { ...from, top: to - 1 } : { ...from, bottom: to - 1 }),
			autoFillColumns: (area, to) => this.fill(area, (from) => to - 1 < from.left ? { ...from, left: to - 1 } : { ...from, right: to - 1 }),
		};
		this.model = new Proxy(own as Model, { get: (_, name) => typeof name === "string" ? this.call(own, name) : undefined });
	}

	private call(own: Partial<Model>, name: string): unknown {
		if (name in own) return own[name as keyof Model];
		const known = this.bound.get(name);
		if (known) return known;
		const moves = MOVES.test(name);
		const call = (...args: unknown[]) => {
			if (!moves && !READS.test(name)) return undefined;
			const model = this.engine?.model;
			if (!model) return undefined;
			const result = (model[name as keyof Model] as (...args: unknown[]) => unknown).apply(model, args);
			if (moves) this.tell();
			return result;
		};
		this.bound.set(name, call);
		return call;
	}

	private fill(area: Area, grown: (from: CellRange) => CellRange) {
		const from = rangeOf(area);
		this.actions?.fill(area.sheet, from, grown(from));
	}

	/** Every colour is worked out again for the theme's own. */
	paint(colors: SheetColors) {
		this.colors = colors;
		this.mixed.clear();
	}

	private mix(fill: string | undefined, color: string | undefined, colors: SheetColors) {
		const key = `${fill ?? ""}|${color ?? ""}`;
		const known = this.mixed.get(key);
		if (known) return known;
		const made = cellColors(fill, color, colors);
		const mixed = { fill: made.fill, text: rgb(made.text) };
		this.mixed.set(key, mixed);
		return mixed;
	}

	private withColors(block: CellsBlock): CellsBlock {
		const { colors, engine } = this;
		if (!colors || !engine) return block;
		const askedFor = (color: string | undefined) => color ? engine.asked.get(color.toLowerCase()) ?? color : undefined;
		const looks = block.styles.map(({ style }) => {
			const color = typeof style.font.color === "string" ? style.font.color : engine.model.resolveColor(style.font.color);
			const fill = typeof style.fill.color === "string" ? style.fill.color : engine.model.resolveColor(style.fill.color);
			return { back: askedFor(fill), text: this.mix(askedFor(fill), askedFor(color), colors).text };
		});
		return {
			...block,
			fills: block.fills.map((run) => run.color ? { ...run, color: this.mix(askedFor(run.color), undefined, colors).fill ?? "" } : run),
			texts: block.texts.map((text) => {
				const look = looks[block.style_indices[(text.row - block.row) * block.width + text.column - block.column]!]!;
				// The grid turns a hex colour about on a dark theme; this one already suits it.
				return { ...text, color: text.color ? this.mix(look.back, text.color, colors).text : look.text };
			}),
		};
	}

	/** Puts another engine behind the grid, at the place the last one was. */
	show(next: SheetEngine | null) {
		const last = this.engine;
		if (last && next) {
			const names = next.model.getWorksheetsProperties().map((sheet) => sheet.name);
			const shown = last.model.getSelectedSheet();
			let index = 0;
			last.model.getWorksheetsProperties().forEach((sheet, from) => {
				const to = names.indexOf(sheet.name);
				if (to < 0) return;
				last.model.setSelectedSheet(from);
				const view = last.model.getSelectedView();
				next.model.setSelectedSheet(to);
				next.model.setSelectedCell(view.row, view.column);
				next.model.setSelectedRange(...view.range);
				next.model.setTopLeftVisibleCell(view.top_row, view.left_column);
				if (from === shown) index = to;
			});
			next.model.setSelectedSheet(index);
		}
		this.engine = next;
		this.tell();
	}

	select(index: number, range: CellRange, active: CellAt = { row: range.top, column: range.left }) {
		const model = this.engine?.model;
		if (!model) return;
		model.setSelectedSheet(index);
		model.setSelectedCell(active.row + 1, active.column + 1);
		model.setSelectedRange(range.top + 1, range.left + 1, range.bottom + 1, range.right + 1);
		this.tell();
	}

	openTab(index: number) {
		this.engine?.model.setSelectedSheet(index);
		this.tell();
	}

	readonly getPlace = () => this.place;

	readonly subscribe = (listener: () => void) => {
		this.listeners.add(listener);
		return () => { this.listeners.delete(listener); };
	};

	/** The place now, once for all the moves of one gesture. */
	tell() {
		if (this.telling) return;
		this.telling = true;
		queueMicrotask(() => {
			this.telling = false;
			const model = this.engine?.model;
			if (!model) return;
			const { sheet, row, column, range: [top, left, bottom, right] } = model.getSelectedView();
			const place: SheetPlace = {
				index: sheet,
				active: { row: row - 1, column: column - 1 },
				range: { top: Math.min(top, bottom) - 1, left: Math.min(left, right) - 1, bottom: Math.max(top, bottom) - 1, right: Math.max(left, right) - 1 },
			};
			if (samePlace(place, this.place)) return;
			this.place = place;
			this.listeners.forEach((listener) => listener());
		});
	}
}

const rgb = (hex: string) => `rgb(${[1, 3, 5].map((at) => Number.parseInt(hex.slice(at, at + 2), 16)).join(" ")})`;
