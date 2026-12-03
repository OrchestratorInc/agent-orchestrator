import type { PptxFiles } from "@aiden0z/pptx-renderer";
import { OfficeTooLargeError } from "./office-zip";

/**
 * Drawing a slide costs far more than its size: the renderer measures as it
 * adds, so the time grows with the square of what is on it. At these limits a
 * slide takes about two seconds.
 */
const MAX_SLIDE_OBJECTS = 500;
const MAX_SLIDE_TEXT = 12_000;
/** Characters of text on one slide: a million draw in about a second and 300 MB, and time and memory grow with them. */
const MAX_SLIDE_CHARACTERS = 1_000_000;
/** Data points in one chart, its categories counted too. One of 100,000 draws in about two seconds. */
const MAX_CHART_POINTS = 200_000;

// A name's prefix is the file's to choose.
const OBJECT = /<(?:[^\s<>/:]+:)?(?:sp|pic|cxnSp|graphicFrame)[\s>/]/g;
/** Paragraphs, runs, breaks and fields. */
const TEXT = /<(?:[^\s<>/:]+:)?(?:p|r|br|fld)[\s>/]/g;
const POINT = /<(?:[^\s<>/:]+:)?pt[\s>/]/g;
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
 * drawing or chart on one, that would hold up the app while it draws.
 */
export function checkSlides(files: Pick<PptxFiles, "charts" | "diagramDrawings" | "slideLayouts" | "slideMasters" | "slides">): void {
	for (const parts of [files.slides, files.slideLayouts, files.slideMasters, files.diagramDrawings]) {
		for (const xml of parts.values()) if (exceeds(xml, OBJECT, MAX_SLIDE_OBJECTS) || exceeds(xml, TEXT, MAX_SLIDE_TEXT) || exceedsCharacters(xml)) throw new OfficeTooLargeError();
	}
	for (const xml of files.charts.values()) if (exceeds(xml, POINT, MAX_CHART_POINTS)) throw new OfficeTooLargeError();
}
