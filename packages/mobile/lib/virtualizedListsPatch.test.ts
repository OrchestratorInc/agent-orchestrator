// Tests for patches/@react-native+virtualized-lists+*.patch. The patched
// Flow sources are loaded from node_modules as installed (postinstall runs
// patch-package), so these check what ships, not a copy.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const nodeRequire = createRequire(import.meta.url);
const babel = nodeRequire("@babel/core") as {
	transformSync(code: string, options: object): { code: string } | null;
};

function loadListModule(name: string): Record<string, unknown> {
	const file = nodeRequire.resolve(`@react-native/virtualized-lists/Lists/${name}`);
	const output = babel.transformSync(readFileSync(file, "utf8"), {
		filename: file,
		configFile: false,
		babelrc: false,
		plugins: [
			"babel-plugin-syntax-hermes-parser",
			["@babel/plugin-transform-flow-strip-types", { all: true }],
			"@babel/plugin-transform-modules-commonjs",
		],
	});
	const loaded = { exports: {} as Record<string, unknown> };
	// VirtualizeUtils reaches react-native's feature flags; the aggregator only
	// takes its default key extractor, and every test passes its own.
	const localRequire = (id: string) =>
		id === "./VirtualizeUtils" ? { keyExtractor: (_: unknown, index: number) => String(index) } : nodeRequire(id);
	new Function("require", "module", "exports", output!.code)(localRequire, loaded, loaded.exports);
	return loaded.exports;
}

type CellMetrics = { index: number; length: number; offset: number; isMounted: boolean };
type Item = { key: string };
type Props = {
	data: Item[];
	getItemCount: (data: Item[]) => number;
	getItem: (data: Item[], index: number) => Item;
	keyExtractor: (item: Item, index: number) => string;
	getItemLayout?: (data: Item[] | null | undefined, index: number) => { length: number; offset: number; index: number };
	extraData?: unknown;
};
type Aggregator = {
	notifyCellLayout(args: {
		cellIndex: number;
		cellKey: string;
		orientation: { horizontal: boolean; rtl: boolean };
		layout: { x: number; y: number; width: number; height: number };
	}): boolean;
	notifyCellUnmounted(cellKey: string): void;
	notifyListContentLayout(args: { layout: { width: number; height: number }; orientation: { horizontal: boolean; rtl: boolean } }): void;
	notifyPrepended(count: number): void;
	notifyReordered(props: Props): void;
	awaitsPrependedLayout(): boolean;
	awaitsPrependedMount(): boolean;
	takeShiftDistance(): number;
	getAverageCellLength(): number;
	getHighestMeasuredCellIndex(): number;
	getCellMetrics(index: number, props: Props): CellMetrics | null;
	getCellMetricsApprox(index: number, props: Props): CellMetrics;
	getCellsLengthApprox(first: number, last: number, props: Props): number;
	_cellMetrics: Map<string, CellMetrics>;
};
type PendingScrollUpdate = { contentLengths: number[]; offset: number; at: number; shift?: number; laidOut?: boolean };

const ListMetricsAggregator = loadListModule("ListMetricsAggregator").default as new () => Aggregator;
type ContentHold = { since: number | null; first: number | null; at: number; for: number };
type HoldStep = { hold: ContentHold; started: boolean; consumed: boolean };
const landing = loadListModule("ScrollLanding") as {
	NO_CONTENT_HOLD: ContentHold;
	nextContentHold(
		hold: ContentHold,
		contentLength: number,
		eventContentLength: number,
		resizedAboveAt: number | null,
		offset: number,
		now: number,
	): HoldStep;
	holdsWindow(hold: ContentHold, now: number): boolean;
	holdEndsAt(hold: ContentHold): number;
	heldShrink(shrink: number, room: number, margin: number): number;
	isFromBeforeLanding(waiting: PendingScrollUpdate, contentLength: number, offset: number, visibleLength: number, now: number): boolean;
	isStaleForLanding(
		waiting: PendingScrollUpdate | null,
		contentLength: number,
		offset: number,
		visibleLength: number,
		now: number,
		awaitsPrependedMount: boolean,
	): boolean;
};

const orientation = { horizontal: false, rtl: false };

// Module-level, as a list keeps them: the key cache compares them.
const getItemCount = (data: Item[]) => data.length;
const getItem = (data: Item[], index: number) => data[index];
const keyExtractor = (item: Item) => item.key;

function listProps(data: Item[], extra: Partial<Props> = {}): Props {
	return { data, getItemCount, getItem, keyExtractor, ...extra };
}

function items(count: number, prefix = "k"): Item[] {
	return Array.from({ length: count }, (_, index) => ({ key: `${prefix}${index}` }));
}

function layOut(metrics: Aggregator, data: Item[], index: number, y: number, height: number) {
	return metrics.notifyCellLayout({
		cellIndex: index,
		cellKey: data[index].key,
		orientation,
		layout: { x: 0, y, width: 300, height },
	});
}

// The same estimate walked cell by cell, with no sums or caches: from the
// nearest cell mounted where its metrics say, each cell between as last laid
// out or the average.
function walkApprox(metrics: Aggregator, index: number, props: Props): CellMetrics {
	const keys = props.data.map((item, at) => props.keyExtractor(item, at));
	const frames = metrics._cellMetrics;
	const average = metrics.getAverageCellLength();
	const own = frames.get(keys[index]);
	if (own && own.index === index && own.isMounted) return own;
	const lengthAt = (at: number) => frames.get(keys[at])?.length ?? average;
	const mountedAt = (at: number) => {
		const frame = frames.get(keys[at]);
		return frame != null && frame.isMounted && frame.index === at ? frame : null;
	};
	const length = own ? own.length : average;
	for (let at = index - 1; at >= 0; at--) {
		const frame = mountedAt(at);
		if (frame) {
			let offset = frame.offset + frame.length;
			for (let between = at + 1; between < index; between++) offset += lengthAt(between);
			return { length, offset, index, isMounted: false };
		}
	}
	for (let at = index + 1; at < keys.length; at++) {
		const frame = mountedAt(at);
		if (frame) {
			let offset = frame.offset;
			for (let between = index; between < at; between++) offset -= lengthAt(between);
			return { length, offset, index, isMounted: false };
		}
	}
	const offset = own && own.index === index ? own.offset : average * index;
	return { length, offset, index, isMounted: false };
}

function walkSpan(metrics: Aggregator, first: number, last: number, props: Props): number {
	const average = metrics.getAverageCellLength();
	let total = 0;
	for (let at = first; at <= last; at++) {
		total += metrics._cellMetrics.get(props.keyExtractor(props.data[at], at))?.length ?? average;
	}
	return total;
}

function expectClose(actual: number, expected: number) {
	expect(Math.abs(actual - expected)).toBeLessThan(1e-6 * Math.max(1, Math.abs(expected)));
}

describe("ListMetricsAggregator estimates", () => {
	it("match a cell-by-cell walk through random layouts, unmounts, re-measures and prepends", () => {
		let seed = 7;
		const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
		let checks = 0;
		for (let trial = 0; trial < 150; trial++) {
			let data = items(5 + Math.floor(random() * 300));
			const metrics = new ListMetricsAggregator();
			const probe = (count: number) => {
				const props = listProps(data);
				for (let k = 0; k < count; k++) {
					const index = Math.floor(random() * data.length);
					const got = metrics.getCellMetricsApprox(index, props);
					const want = walkApprox(metrics, index, props);
					expectClose(got.offset, want.offset);
					expectClose(got.length, want.length);
					expect(got.isMounted).toBe(want.isMounted);
					checks++;
				}
			};
			const lay = (from: number, to: number) => {
				let y = from * 50 + random() * 200;
				for (let index = from; index <= to && index < data.length; index++) {
					const height = 20 + Math.floor(random() * 400);
					layOut(metrics, data, index, y, height);
					y += height;
					probe(3);
				}
			};
			const unmount = (from: number, to: number) => {
				for (let index = from; index <= to && index < data.length; index++) {
					metrics.notifyCellUnmounted(data[index].key);
					probe(3);
				}
			};
			const remeasure = () => {
				if (random() < 0.5) {
					const index = Math.floor(random() * data.length);
					layOut(metrics, data, index, index * 37, 20 + Math.floor(random() * 400));
					probe(3);
				}
			};
			const first = Math.floor(random() * data.length);
			const second = Math.floor(random() * data.length);
			probe(3);
			lay(first, first + 10);
			remeasure();
			if (random() < 0.7) unmount(first, first + 10);
			lay(second, second + 8);
			remeasure();
			lay(second + 5, second + 14);
			if (random() < 0.5) {
				const added = 1 + Math.floor(random() * 40);
				data = [...items(added, `p${trial}-`), ...data];
				metrics.notifyPrepended(added);
				probe(3);
				if (random() < 0.5) lay(second + added, second + added + 3);
				remeasure();
			}
			const props = listProps(data);
			for (let index = 0; index < data.length; index++) {
				const got = metrics.getCellMetricsApprox(index, props);
				const want = walkApprox(metrics, index, props);
				expectClose(got.offset, want.offset);
				expectClose(got.length, want.length);
				checks++;
			}
			for (let k = 0; k < 20; k++) {
				const from = Math.floor(random() * data.length);
				const to = Math.min(data.length - 1, from + Math.floor(random() * 50));
				expectClose(metrics.getCellsLengthApprox(from, to, props), walkSpan(metrics, from, to, props));
				checks++;
			}
		}
		expect(checks).toBeGreaterThan(30000);
	});

	it("match the walk when keys repeat", () => {
		const data = Array.from({ length: 60 }, (_, index) => ({ key: index % 7 === 3 ? "dup" : `k${index}` }));
		const props = listProps(data);
		const metrics = new ListMetricsAggregator();
		const compare = () => {
			for (let index = 0; index < data.length; index++) {
				const got = metrics.getCellMetricsApprox(index, props);
				const want = walkApprox(metrics, index, props);
				expectClose(got.offset, want.offset);
				expectClose(got.length, want.length);
			}
		};
		let y = 400;
		for (let index = 10; index < 30; index++) {
			const height = 20 + ((index * 37) % 300);
			layOut(metrics, data, index, y, height);
			y += height;
			compare();
		}
		for (let index = 10; index < 20; index++) {
			metrics.notifyCellUnmounted(data[index].key);
			compare();
		}
	});

	it("returns a mounted cell's own metrics", () => {
		const data = items(10);
		const props = listProps(data);
		const metrics = new ListMetricsAggregator();
		layOut(metrics, data, 4, 400, 80);
		expect(metrics.getCellMetricsApprox(4, props)).toEqual({ index: 4, offset: 400, length: 80, isMounted: true });
	});

	it("places an unmounted cell from the nearest mounted cell, not from where it last laid out", () => {
		const data = items(10);
		const props = listProps(data);
		const metrics = new ListMetricsAggregator();
		layOut(metrics, data, 2, 100, 50); // later unmounted, its offset from before
		layOut(metrics, data, 5, 500, 40);
		layOut(metrics, data, 6, 540, 60);
		metrics.notifyCellUnmounted(data[2].key);
		expect(metrics.getAverageCellLength()).toBe(50);
		// After the last mounted cell: 540 + 60, then cells 7 and 8 at the average.
		expect(metrics.getCellMetricsApprox(9, props)).toEqual({ index: 9, offset: 700, length: 50, isMounted: false });
		// Before the first mounted cell, back from it: 3 and 4 at the average,
		// 2 as last laid out.
		expect(metrics.getCellMetricsApprox(2, props)).toEqual({ index: 2, offset: 350, length: 50, isMounted: false });
		expect(metrics.getCellMetricsApprox(0, props).offset).toBe(250);
	});

	it("falls back to a cell's own frame, then the average, with nothing mounted", () => {
		const data = items(10);
		const props = listProps(data);
		const metrics = new ListMetricsAggregator();
		layOut(metrics, data, 3, 333, 30);
		layOut(metrics, data, 4, 363, 70);
		metrics.notifyCellUnmounted(data[3].key);
		metrics.notifyCellUnmounted(data[4].key);
		expect(metrics.getCellMetricsApprox(3, props)).toEqual({ index: 3, offset: 333, length: 30, isMounted: false });
		expect(metrics.getCellMetricsApprox(8, props)).toEqual({ index: 8, offset: 400, length: 50, isMounted: false });
	});

	it("forgets which cells are mounted when the list turns, as React Native forgets their metrics", () => {
		const data = items(6);
		const metrics = new ListMetricsAggregator();
		for (let index = 0; index < 4; index++) layOut(metrics, data, index, index * 10, 10);
		const props = listProps(data);
		// Reads, and keeps, the places of the mounted cells.
		expect(metrics.getCellMetricsApprox(5, props).offset).toBe(50);
		// The content's size can tell the turn before any cell lays out again.
		metrics.notifyListContentLayout({ layout: { width: 60, height: 10 }, orientation: { horizontal: true, rtl: false } });
		expect(metrics.getCellMetricsApprox(5, props)).toEqual({ index: 5, length: 0, offset: 0, isMounted: false });
	});

	it("takes exact layout from getItemLayout for a cell measured and unmounted since", () => {
		const data = items(10);
		const getItemLayout = (_: unknown, index: number) => ({ index, length: 40, offset: index * 40 });
		const props = listProps(data, { getItemLayout });
		const metrics = new ListMetricsAggregator();
		layOut(metrics, data, 3, 999, 40); // laid out somewhere else, then gone
		metrics.notifyCellUnmounted(data[3].key);
		layOut(metrics, data, 5, 200, 40);
		expect(metrics.getCellMetricsApprox(3, props)).toEqual({ index: 3, offset: 120, length: 40, isMounted: false });
		expect(metrics.getCellMetricsApprox(5, props)).toEqual({ index: 5, offset: 200, length: 40, isMounted: true });
		// Never laid out: getCellMetrics reports exact layout as mounted.
		expect(metrics.getCellMetricsApprox(8, props)).toEqual({ index: 8, offset: 320, length: 40, isMounted: true });
		expect(metrics.getCellsLengthApprox(2, 4, props)).toBe(120);
	});

	it("reads the keys again when extraData changes, as when data is mutated in place", () => {
		const data = items(6);
		const metrics = new ListMetricsAggregator();
		for (let index = 0; index < 6; index++) layOut(metrics, data, index, index * 10, 10);
		for (let index = 0; index < 6; index++) metrics.notifyCellUnmounted(data[index].key);
		layOut(metrics, data, 0, 0, 10);
		expect(metrics.getCellsLengthApprox(1, 5, listProps(data, { extraData: 1 }))).toBe(50);
		// In place: one new row at the end, its length not known (average 10),
		// another made long and measured.
		data[5] = { key: "fresh" };
		metrics.notifyCellLayout({ cellIndex: 5, cellKey: "fresh", orientation, layout: { x: 0, y: 0, width: 1, height: 70 } });
		expect(metrics.getCellsLengthApprox(1, 5, listProps(data, { extraData: 2 }))).toBe(110);
	});
});

describe("ListMetricsAggregator rounding", () => {
	it("keeps its estimates when a row's length only rounds the other way", () => {
		const data = items(300);
		const props = listProps(data);
		const metrics = new ListMetricsAggregator();
		layOut(metrics, data, 299, 23081.523, 114.286);
		const before = metrics.getCellsLengthApprox(0, 298, props);
		layOut(metrics, data, 299, 23083.809, 113.905);
		expect(metrics.getCellsLengthApprox(0, 298, props)).toBe(before);
		layOut(metrics, data, 299, 23083.809, 134.286);
		expect(metrics.getCellsLengthApprox(0, 298, props)).toBeGreaterThan(before);
	});
});

describe("ListMetricsAggregator rows put in above", () => {
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(10_000);
	});
	afterEach(() => vi.useRealTimers());

	function measured(count: number) {
		const data = items(count);
		const metrics = new ListMetricsAggregator();
		for (let index = 0; index < count; index++) layOut(metrics, data, index, index * 10, 10);
		return { data, metrics };
	}

	it("moves the mounted cells by the places and distance the first one re-measured tells", () => {
		const { data, metrics } = measured(21);
		metrics.notifyCellUnmounted("k0");
		metrics.notifyPrepended(2);
		expect(metrics.awaitsPrependedLayout()).toBe(true);
		expect(metrics.awaitsPrependedMount()).toBe(true);
		const next = [...items(2, "p"), ...data];
		// k5 lands two places and 20 points down.
		expect(layOut(metrics, next, 7, 70, 10)).toBe(true);
		expect(metrics.awaitsPrependedLayout()).toBe(false);
		expect(metrics.getHighestMeasuredCellIndex()).toBe(22);
		expect(metrics.getCellMetrics(12, listProps(next))).toEqual({ index: 12, offset: 120, length: 10, isMounted: true });
		// The unmounted cell keeps its old place: it moved for other reasons too.
		expect(metrics._cellMetrics.get("k0")).toMatchObject({ index: 0, offset: 0, isMounted: false });
		expect(metrics.takeShiftDistance()).toBe(20);
		expect(metrics.takeShiftDistance()).toBe(0);
	});

	it("adds two prepends before a re-measure", () => {
		const { data, metrics } = measured(10);
		metrics.notifyPrepended(2);
		metrics.notifyPrepended(3);
		const next = [...items(5, "p"), ...data];
		// A row new to the metrics lays out first: no catch-up from it.
		expect(metrics.awaitsPrependedMount()).toBe(true);
		layOut(metrics, next, 0, 0, 10);
		expect(metrics.awaitsPrependedMount()).toBe(false);
		expect(metrics.awaitsPrependedLayout()).toBe(true);
		// k3 lands five places and 50 points down.
		layOut(metrics, next, 8, 80, 10);
		expect(metrics.awaitsPrependedLayout()).toBe(false);
		expect(metrics._cellMetrics.get("k9")).toMatchObject({ index: 14, offset: 140 });
		expect(metrics.takeShiftDistance()).toBe(50);
	});

	it("does not catch up from a row that moved by another number of places", () => {
		const { data, metrics } = measured(10);
		metrics.notifyPrepended(2);
		const next = [...items(3, "p"), ...data];
		layOut(metrics, next, 6, 60, 10); // k3 three places down, not two
		expect(metrics.awaitsPrependedLayout()).toBe(true);
		expect(metrics._cellMetrics.get("k9")).toMatchObject({ index: 9, offset: 90 });
		// Nor later from the same row.
		layOut(metrics, next, 5, 50, 10);
		expect(metrics._cellMetrics.get("k9")).toMatchObject({ index: 9, offset: 90 });
		expect(metrics.takeShiftDistance()).toBe(0);
	});

	it("stops waiting half a second after the rows first lay out", () => {
		const { data, metrics } = measured(5);
		metrics.notifyPrepended(5);
		vi.setSystemTime(10_100);
		layOut(metrics, [...items(5, "p"), ...data], 0, 0, 10);
		vi.setSystemTime(10_500);
		expect(metrics.awaitsPrependedLayout()).toBe(true);
		vi.setSystemTime(10_600);
		expect(metrics.awaitsPrependedLayout()).toBe(false);
	});

	it("waits while the rows mount, but not past three seconds in all", () => {
		const { data, metrics } = measured(5);
		metrics.notifyPrepended(5);
		vi.setSystemTime(12_900);
		expect(metrics.awaitsPrependedMount()).toBe(true);
		layOut(metrics, [...items(5, "p"), ...data], 0, 0, 10);
		vi.setSystemTime(13_000);
		expect(metrics.awaitsPrependedLayout()).toBe(false);
		expect(metrics.awaitsPrependedMount()).toBe(false);
	});

	it("does not catch up once the wait has expired", () => {
		const { data, metrics } = measured(10);
		metrics.notifyPrepended(2);
		vi.setSystemTime(13_000);
		layOut(metrics, [...items(2, "p"), ...data], 7, 70, 10);
		expect(metrics._cellMetrics.get("k9")).toMatchObject({ index: 9, offset: 90 });
		expect(metrics.takeShiftDistance()).toBe(0);
	});
});

describe("VirtualizedList rows put in above", () => {
	it("keeps separated visible turns through a mixed history page and an immediate new message", () => {
		type Region = { first: number; last: number };
		type Mask = {
			addCells(cells: Region): void;
			enumerateRegions(): (Region & { isSpacer: boolean })[];
			retainMovedCells(
				previous: Mask,
				before: (index: number) => string,
				after: (index: number) => string,
				shift: number,
				holding: boolean,
				budget: number,
			): string | null;
		};
		const Mask = loadListModule("CellRenderMask").CellRenderMask as new (count: number) => Mask;
		const old = items(16);
		const page = items(35, "history");
		[26, 27, 8, 24, 28, 29, 30, 31, 32, 33, 34, 6, 13, 16, 18, 21].forEach((next, i) => {
			page[next] = old[i];
		});
		const before = new Mask(old.length);
		before.addCells({ first: 2, last: 10 });
		const after = new Mask(page.length);
		after.addCells({ first: 28, last: 34 });
		const mounted = (mask: Mask) => mask.enumerateRegions().filter((region) => !region.isSpacer);
		const key = (i: number) => page[i].key;
		expect(after.retainMovedCells(before, (i) => old[i].key, key, 26, false, 4)).toBe("moved");
		expect(mounted(after)).toMatchObject([{ first: 8, last: 8 }, { first: 24, last: 34 }]);
		const appended = new Mask(page.length + 1);
		expect(appended.retainMovedCells(after, key, key, 0, true, 4)).toBe("held");
		expect(mounted(appended)).toEqual(mounted(after));
	});

	it("reindexes a tall turn that moved without a new layout and cancels the previous page shift", () => {
		const metrics = new ListMetricsAggregator();
		const data = items(6);
		layOut(metrics, data, 2, 140, 4500);
		metrics.notifyPrepended(2);
		const next = listProps([data[3], data[2], data[0], data[1], data[4], data[5], { key: "new" }]);
		metrics.notifyReordered(next);
		expect(metrics.awaitsPrependedLayout()).toBe(false);
		expect(metrics.getCellMetrics(1, next)).toMatchObject({ index: 1, offset: 140, length: 4500, isMounted: true });
	});

	// React Native 0.88 sets the count to 1 instead. `componentDidUpdate` tells
	// a second page put in while the first still settles by the count rising.
	it("counts each insert, so a second one during a wait is noticed", () => {
		const source = readFileSync(nodeRequire.resolve("@react-native/virtualized-lists/Lists/VirtualizedList"), "utf8");
		expect(source).toContain("prevState.pendingScrollUpdateCount + 1");
		expect(source).toContain("this.state.pendingScrollUpdateCount > prevState.pendingScrollUpdateCount");
	});
});

describe("ScrollLanding", () => {
	const waiting: PendingScrollUpdate = { contentLengths: [5000, 5400], offset: 1000, at: 10_000 };
	const screen = 800;

	it("has nothing to wait for without rows put in above", () => {
		expect(landing.isStaleForLanding(null, 9000, 0, screen, 10_000, true)).toBe(false);
	});

	it("reads an event within the wait and less than a screen below the old offset as from before", () => {
		expect(landing.isStaleForLanding(waiting, 9000, 1799, screen, 10_400, false)).toBe(true);
	});

	it("reads an event within the wait with a content size from before as from before", () => {
		expect(landing.isStaleForLanding(waiting, 5400, 6000, screen, 10_400, false)).toBe(true);
		expect(landing.isStaleForLanding(waiting, 5401, 6000, screen, 10_400, false)).toBe(true);
		expect(landing.isStaleForLanding(waiting, 5401.5, 6000, screen, 10_400, false)).toBe(false);
	});

	it("takes an event a screen below with a new content size as where the scroll view moved", () => {
		expect(landing.isStaleForLanding(waiting, 9000, 1800, screen, 10_100, false)).toBe(false);
	});

	it("ends the wait after half a second once the rows have laid out", () => {
		expect(landing.isStaleForLanding(waiting, 5000, 1000, screen, 10_500, false)).toBe(false);
		expect(landing.isStaleForLanding({ ...waiting, laidOut: true }, 5000, 1000, screen, 10_500, true)).toBe(false);
	});

	it("keeps waiting past half a second while the rows put in above still mount", () => {
		expect(landing.isStaleForLanding(waiting, 5000, 1000, screen, 12_000, true)).toBe(true);
		// Still only for an event from before.
		expect(landing.isStaleForLanding(waiting, 9000, 1800, screen, 12_000, true)).toBe(false);
	});

	it("moves an offset with the rows only within the wait, near the old offset, at the old size", () => {
		expect(landing.isFromBeforeLanding(waiting, 5000, 1200, screen, 10_400)).toBe(true);
		expect(landing.isFromBeforeLanding(waiting, 5000, 1200, screen, 10_500)).toBe(false);
		expect(landing.isFromBeforeLanding(waiting, 5000, 1800, screen, 10_400)).toBe(false);
		expect(landing.isFromBeforeLanding(waiting, 9000, 1200, screen, 10_400)).toBe(false);
	});
});

describe("ScrollLanding content hold", () => {
	function holdDriver() {
		let hold = landing.NO_CONTENT_HOLD;
		let mark: number | null = null;
		let eventLength = 5000;
		let contentLength = 5000;
		const note = (now: number, offset = 1000) => {
			const step = landing.nextContentHold(hold, contentLength, eventLength, mark, offset, now);
			hold = step.hold;
			if (step.consumed) mark = null;
			return step;
		};
		return {
			content: (length: number, now: number) => {
				contentLength = length;
				return note(now);
			},
			event: (length: number, now: number) => {
				eventLength = length;
				return note(now);
			},
			resizedAbove: (now: number, offset?: number) => {
				mark = now;
				return note(now, offset);
			},
			holds: (now: number) => landing.holdsWindow(hold, now),
			hold: () => hold,
		};
	}

	it("never holds for content growing below the screen", () => {
		const list = holdDriver();
		for (let now = 0; now < 5000; now += 50) {
			expect(list.content(5000 + now, now).started).toBe(false);
			expect(list.holds(now)).toBe(false);
		}
	});

	it("holds for half a second after a resize above, told before or after the content size", () => {
		const first = holdDriver();
		first.resizedAbove(100, 1200);
		expect(first.holds(100)).toBe(false);
		expect(first.content(5300, 105).started).toBe(true);
		expect(first.hold()).toMatchObject({ at: 1000, for: 5300 });
		expect(first.holds(604)).toBe(true);
		expect(first.holds(605)).toBe(false);

		const second = holdDriver();
		second.content(5300, 100);
		expect(second.holds(100)).toBe(false);
		expect(second.resizedAbove(105, 1200).started).toBe(true);
		expect(second.hold()).toMatchObject({ at: 1200, for: 5300 });
		expect(second.holds(604)).toBe(true);
	});

	it("ends the hold once an event reports the new content size", () => {
		const list = holdDriver();
		list.resizedAbove(100);
		list.content(5300, 100);
		expect(list.holds(150)).toBe(true);
		list.event(5300, 150);
		expect(list.holds(150)).toBe(false);
		expect(list.hold().since).toBe(null);
	});

	it("does not restart the hold for growth below after a resize above", () => {
		const list = holdDriver();
		list.resizedAbove(100);
		list.content(5300, 100);
		// A row streaming in below, a moment later.
		expect(list.content(5340, 150).started).toBe(false);
		expect(list.holds(599)).toBe(true);
		expect(list.holds(600)).toBe(false);
	});

	it("restarts the hold for a resize above told before its content size", () => {
		const list = holdDriver();
		list.resizedAbove(0);
		list.content(5300, 0);
		expect(list.resizedAbove(300, 1500).started).toBe(false);
		expect(list.content(5600, 301).started).toBe(true);
		expect(list.hold()).toMatchObject({ since: 301, first: 0, for: 5600 });
		expect(list.holds(800)).toBe(true);
	});

	it("does not take a resize above told too long before the content size", () => {
		const list = holdDriver();
		list.resizedAbove(100);
		expect(list.content(5300, 350).started).toBe(false);
	});

	it("caps restarts at a second from the first start", () => {
		const list = holdDriver();
		let length = 5000;
		for (let now = 0; now <= 1200; now += 100) {
			length += 50;
			list.resizedAbove(now);
			list.content(length, now);
		}
		expect(list.holds(999)).toBe(true);
		expect(list.holds(1000)).toBe(false);
		expect(list.holds(1200)).toBe(false);
	});

	it("ends a hold half a second after it starts, or at the cap when restarts run into it", () => {
		const list = holdDriver();
		list.resizedAbove(0);
		list.content(5300, 0);
		expect(landing.holdEndsAt(list.hold())).toBe(500);
		list.resizedAbove(450);
		list.content(5600, 450);
		expect(landing.holdEndsAt(list.hold())).toBe(950);
		list.resizedAbove(900);
		list.content(5900, 900);
		expect(landing.holdEndsAt(list.hold())).toBe(1000);
	});

	it("gives a hold that starts after the last one lapsed its own second", () => {
		const list = holdDriver();
		list.resizedAbove(0);
		list.content(5300, 0);
		// No event comes (the list at rest); much later rows above resize again.
		list.resizedAbove(5000);
		expect(list.content(5600, 5000).started).toBe(true);
		expect(list.holds(5400)).toBe(true);
	});
});

describe("ScrollLanding held shrink", () => {
	it("never lets the content above shrink by more than is left below the screen", () => {
		for (const [shrink, room] of [[1333, 1214], [3690, 1372], [900, 0], [9000, 5000], [40, 2000]]) {
			const held = landing.heldShrink(shrink, room, 457);
			expect(shrink - held).toBeLessThanOrEqual(room);
			expect(held).toBeGreaterThanOrEqual(0);
		}
	});

	it("lets all of it go once the end is far enough", () => {
		expect(landing.heldShrink(1333, 1333 + 457, 457)).toBe(0);
		expect(landing.heldShrink(100, 300, 0)).toBe(0);
	});
});
