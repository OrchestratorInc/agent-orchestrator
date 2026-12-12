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
/** A chart series, in a chart of any kind. */
const SERIES = /<([\w.-]+:)?ser\b[^>]*>[\s\S]*?<\/\1ser>/g;
/** A series' cached or literal values, by its prefix and name. */
const CACHE = /<([\w.-]+:)?(numCache|strCache|numLit|strLit)\b([^>]*)>([\s\S]*?)<\/\1\2>/g;
const POINT_COUNT = /<(?:[\w.-]+:)?ptCount\b[^>]*?\sval\s*=\s*["']([^"']*)["'][^>]*>/;
const POINT_ELEMENT = /<([\w.-]+:)?pt\b([^>]*?)(?:\/>|>[\s\S]*?<\/\1pt>)/g;
const INDEX = /\sidx\s*=\s*["'](\d+)["']/;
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

/** One cache's declared length and point count. */
function measure(content: string): { values: number; points: number } {
	const declared = POINT_COUNT.exec(content)?.[1];
	let highest = -1;
	let points = 0;
	for (const [, , pointAttributes] of content.matchAll(POINT_ELEMENT)) {
		points += 1;
		const index = Number(INDEX.exec(pointAttributes)?.[1]);
		if (Number.isInteger(index) && index < MAX_SERIES_VALUES) highest = Math.max(highest, index);
	}
	return { values: seriesValues(declared === undefined ? undefined : Number(declared), highest), points };
}

/** A cache cut to `kept` values: its count says so, and it keeps only the points that fit. */
function cutCache(content: string, kept: number): string {
	let left = kept;
	return content
		.replace(POINT_COUNT, (tag) => tag.replace(/(\sval\s*=\s*["'])[^"']*(["'])/, `$1${kept}$2`))
		.replace(POINT_ELEMENT, (point, _prefix, pointAttributes: string) => {
			const index = Number(INDEX.exec(pointAttributes)?.[1]);
			return Number.isInteger(index) && index < kept && left-- > 0 ? point : "";
		});
}

/**
 * A chart drawn with at most MAX_CHART_POINTS values. Series are kept whole,
 * in order, while they fit; the one that reaches the budget is drawn with its
 * values cut to an equal length, and those after it are left out (the renderer
 * cannot draw a series with no values). A chart within the budget is unchanged.
 */
export function cappedChart(xml: string): string {
	let room = MAX_CHART_POINTS;
	return xml.replace(SERIES, (series: string) => {
		const caches = [...series.matchAll(CACHE)].map((match) => measure(match[4]));
		const need = caches.reduce((total, cache) => total + cache.values, 0);
		if (need <= room && caches.every((cache) => cache.points <= cache.values)) {
			room -= need;
			return series;
		}
		const length = caches.length === 0 ? 0 : Math.floor(room / caches.length);
		if (length < 1) return "";
		let at = 0;
		return series.replace(CACHE, (_whole, prefix: string | undefined, name: string, attributes: string, content: string) => {
			const kept = Math.min(caches[at++].values, length);
			room -= kept;
			return `<${prefix ?? ""}${name}${attributes}>${cutCache(content, kept)}</${prefix ?? ""}${name}>`;
		});
	});
}

/** The presentation with each chart capped as cappedChart does. */
export function withChartsCapped<T extends Pick<PptxFiles, "charts">>(files: T): T {
	return { ...files, charts: new Map([...files.charts].map(([path, xml]) => [path, cappedChart(xml)])) };
}
