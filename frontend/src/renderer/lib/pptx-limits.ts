import type { PptxFiles } from "@aiden0z/pptx-renderer";
import { OfficeTooLargeError } from "./office-zip";

/**
 * Drawing a slide costs far more than its size: the renderer measures as it
 * adds, so the time grows with the square of what is on it, and the app waits.
 * 750 shapes took 6 s and 1,000 took 15 s; 24,000 pieces of text took 5 to 8 s
 * and 48,000 took 20 s or more.
 */
const MAX_SLIDE_OBJECTS = 750;
const MAX_SLIDE_TEXT = 24_000;
/** Characters of text on one slide: a million draw in about a second and 300 MB, ten million in 2.5 s and 1.2 GB. */
const MAX_SLIDE_CHARACTERS = 5_000_000;
/**
 * Values one chart is drawn with, its categories counted too. One of 100,000
 * draws in about two seconds; past about 120,000 the renderer shows its own
 * error in the chart's place. It makes room for as many values as a series
 * says it has, up to 10,000 each, whatever its points.
 */
export const MAX_CHART_POINTS = 100_000;
/** The renderer's own limit on one series' values. */
const MAX_SERIES_VALUES = 10_000;

// A name's prefix is the file's to choose.
const OBJECT = /<(?:[^\s<>/:]+:)?(?:sp|pic|cxnSp|graphicFrame)[\s>/]/g;
/** Paragraphs, runs, breaks and fields. */
const TEXT = /<(?:[^\s<>/:]+:)?(?:p|r|br|fld)[\s>/]/g;
/** A series' cached or literal values. */
const CACHES = "numCache, strCache, numLit, strLit";
/** A text element's content, up to the next tag. */
const CHARACTERS = /<(?:[^\s<>/:]+:)?t(?:\s[^<>]*)?>([^<]*)/g;

function exceeds(xml: string, pattern: RegExp, limit: number): boolean {
	let count = 0;
	for (const _ of xml.matchAll(pattern)) if (++count > limit) return true;
	return false;
}

function exceedsCharacters(xml: string): boolean {
	let count = 0;
	for (const [, text] of xml.matchAll(CHARACTERS)) if ((count += text.length) > MAX_SLIDE_CHARACTERS) return true;
	return false;
}

/**
 * Throws OfficeTooLargeError for a presentation with a slide, or a SmartArt
 * drawing on one, that would hold up the app while it draws.
 */
export function checkSlides(files: Pick<PptxFiles, "charts" | "diagramDrawings" | "slideLayouts" | "slideMasters" | "slides">): void {
	for (const parts of [files.slides, files.slideLayouts, files.slideMasters, files.diagramDrawings]) {
		for (const xml of parts.values()) if (exceeds(xml, OBJECT, MAX_SLIDE_OBJECTS) || exceeds(xml, TEXT, MAX_SLIDE_TEXT) || exceedsCharacters(xml)) throw new OfficeTooLargeError();
	}
}

/** How many values the renderer makes room for, from a series' declared count and the points it has. */
function seriesValues(declared: number | undefined, highest: number): number {
	const counted = highest + 1;
	if (declared === undefined || !Number.isFinite(declared) || declared < 0) return counted;
	const whole = Math.floor(declared);
	return whole > MAX_SERIES_VALUES ? counted : Math.min(Math.max(whole, counted), MAX_SERIES_VALUES);
}

/** An attribute as the renderer reads it: under any prefix, when it is not there without one. */
function attribute(element: Element, name: string): string | undefined {
	return element.getAttribute(name) ?? Array.from(element.attributes).find((entry) => entry.localName === name)?.value;
}

/** An element's own children of a name, which are the ones the renderer reads. */
function own(element: Element, name: string): Element[] {
	return Array.from(element.children).filter((child) => child.localName === name);
}

/** A point's place in its list. */
function pointIndex(point: Element): number {
	return Number(attribute(point, "idx") ?? Number.NaN);
}

/** One cache's declared length and point count. */
function measure(cache: Element): { cache: Element; points: number; values: number } {
	const [count] = own(cache, "ptCount");
	const declared = count && attribute(count, "val");
	const points = own(cache, "pt");
	let highest = -1;
	for (const point of points) {
		const index = pointIndex(point);
		if (Number.isInteger(index) && index < MAX_SERIES_VALUES) highest = Math.max(highest, index);
	}
	return { cache, points: points.length, values: seriesValues(declared === undefined ? undefined : Number(declared), highest) };
}

/** Cuts a cache to `kept` values: its count says so, and it keeps only the points that fit. */
function cutCache(cache: Element, kept: number): void {
	let left = kept;
	own(cache, "ptCount")[0]?.setAttribute("val", String(kept));
	for (const point of own(cache, "pt")) {
		const index = pointIndex(point);
		if (Number.isInteger(index) && index >= 0 && index < kept && left > 0) left -= 1;
		else point.remove();
	}
}

/**
 * A chart drawn with at most MAX_CHART_POINTS values. Series are kept whole,
 * in order, while they fit; the one that reaches the budget is drawn with its
 * values cut to an equal length, and those after it are left out (the renderer
 * cannot draw a series with no values). A chart within the budget is unchanged.
 */
export function cappedChart(xml: string): string {
	const document = new DOMParser().parseFromString(xml, "application/xml");
	// The renderer cannot read a chart that does not parse either.
	if (document.querySelector("parsererror")) return xml;
	let room = MAX_CHART_POINTS;
	let changed = false;
	const series = own(document.documentElement, "chart").slice(0, 1)
		.flatMap((chart) => own(chart, "plotArea").slice(0, 1))
		.flatMap((plot) => Array.from(plot.children))
		.flatMap((kind) => own(kind, "ser"));
	for (const one of series) {
		const caches = Array.from(one.querySelectorAll(CACHES), measure);
		const need = caches.reduce((total, cache) => total + cache.values, 0);
		if (need <= room && caches.every((cache) => cache.points <= cache.values)) {
			room -= need;
			continue;
		}
		changed = true;
		const length = caches.length === 0 ? 0 : Math.floor(room / caches.length);
		if (length < 1) {
			one.remove();
			continue;
		}
		for (const { cache, values } of caches) {
			const kept = Math.min(values, length);
			room -= kept;
			cutCache(cache, kept);
		}
	}
	return changed ? new XMLSerializer().serializeToString(document) : xml;
}

/** The presentation with each chart capped as cappedChart does. */
export function withChartsCapped<T extends Pick<PptxFiles, "charts">>(files: T): T {
	return { ...files, charts: new Map([...files.charts].map(([path, xml]) => [path, cappedChart(xml)])) };
}
