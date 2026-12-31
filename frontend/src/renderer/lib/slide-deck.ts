import { escapeText, sourceTags } from "./artifact-text-edits";
import { framePathOf } from "./canvas-frame-document";
import { mergeNotes, slideNotes, withoutNotes, writeSlideNotes } from "./slide-notes";

/** The deck's page drawn by deck_mode.js as `deck` says. */
export const deckPage = (page: string, deck: object) => `${page}#${new URLSearchParams({ "ao-deck": JSON.stringify(deck) }).toString()}`;

/** A deck's source cut at its slides: `gaps[i]` comes before `slides[i]`, and the last gap after the last slide. */
export type SlideDeck = { gaps: string[]; slides: string[] };

const SLIDE_ATTRIBUTE = /\sdata-slide(?=[\s=/>])/i;

export function isSlideDeckPath(path: string): boolean {
	return /\.slides\.html?$/i.test(path);
}

/** The deck's slides, or null when the source has none or the page would not have them where the source does. */
export function readSlideDeck(source: string): SlideDeck | null {
	const deck: SlideDeck = { gaps: [], slides: [] };
	let from = 0;
	let start = -1;
	let depth = 0;
	for (const tag of sourceTags(source)) {
		if (tag.name !== "section") continue;
		if (start < 0) {
			if (tag.closing || !SLIDE_ATTRIBUTE.test(source.slice(tag.start, tag.end))) continue;
			start = tag.start;
			depth = 1;
		} else {
			depth += tag.closing ? -1 : 1;
			if (depth) continue;
			deck.gaps.push(source.slice(from, start));
			deck.slides.push(source.slice(start, tag.end));
			from = tag.end;
			start = -1;
		}
	}
	if (start >= 0 || !deck.slides.length) return null;
	deck.gaps.push(source.slice(from));
	return matchesPage(deck) ? deck : null;
}

/** Marks each slide's start and end, and checks the browser's own parser puts them around the page's slides. */
function matchesPage({ gaps, slides }: SlideDeck): boolean {
	const marked = slides.map((slide, i) => `${gaps[i]}${slide.slice(0, 8)} data-ao-slide-start="${i}"${slide.slice(8)}<!--ao-slide-end-${i}-->`).join("") + gaps.at(-1);
	const { body } = new DOMParser().parseFromString(marked, "text/html");
	const found = Array.from(body.children).filter((element) => element.matches("section[data-slide]"));
	return found.length === slides.length && found.every((element, i) =>
		element.getAttribute("data-ao-slide-start") === String(i)
		&& element.nextSibling?.nodeType === Node.COMMENT_NODE && element.nextSibling.nodeValue === `ao-slide-end-${i}`);
}

function sourceOf({ gaps, slides }: SlideDeck): string {
	return gaps.map((gap, i) => gap + (slides[i] ?? "")).join("");
}

/** A slide by what it draws: not its notes, nor the space where they were. */
function drawn(slide: string): string {
	const bare = withoutNotes(slide);
	const close = bare.search(/<\/section\s*>$/i);
	return close < 0 ? bare : bare.slice(0, close).trimEnd() + bare.slice(close);
}

/** The deck by what it draws, the same before and after a change to its notes only. */
export function drawnDeck(source: string): string {
	const deck = readSlideDeck(source);
	return deck ? sourceOf({ gaps: deck.gaps, slides: deck.slides.map(drawn) }) : source;
}

/** Where the slide seen at `index` as `slide` is now, or -1 when the file changed too much to tell. Notes saved since then do not matter. */
function findSlide(deck: Pick<SlideDeck, "slides">, index: number, slide: string): number {
	const slides = deck.slides.map(drawn);
	const wanted = drawn(slide);
	if (slides[index] === wanted) return index;
	const found = slides.indexOf(wanted);
	return found >= 0 && slides.indexOf(wanted, found + 1) < 0 ? found : -1;
}

/**
 * The slide seen at `index` among the `shown` slides, found in `before` and
 * read in `after`: the same source with only attributes changed since, such as
 * boxes brought to the top. `before` holds only the view's own changes since
 * `shown`, so when that slide alone changed, as text typed on it was saved
 * meanwhile, it is still the slide at `index`. Null when `before` changed too
 * much to tell.
 */
export function slideAfter(before: string, after: string, shown: readonly string[], index: number): { index: number; slide: string } | null {
	const deck = readSlideDeck(before);
	const changed = readSlideDeck(after);
	const slide = shown[index];
	if (!deck || !changed || slide === undefined || changed.slides.length !== deck.slides.length) return null;
	let at = findSlide(deck, index, slide);
	if (at < 0 && deck.slides.length === shown.length && deck.slides.every((each, i) => i === index || each === shown[i])) at = index;
	return at < 0 ? null : { index: at, slide: changed.slides[at]! };
}

/** Where the slide at `index` of `before` is in `now`, or -1. One rewritten where it stood, in a deck of as many slides, is still that slide. */
export function placeOfSlide(now: readonly string[], before: readonly string[], index: number): number {
	const at = findSlide({ slides: [...now] }, index, before[index]!);
	if (at >= 0 || now.length !== before.length) return at;
	const there = drawn(now[index]!);
	return before.some((slide) => drawn(slide) === there) ? -1 : index;
}

/**
 * The source with the notes typed on the slide at `index` of `seen`, which were
 * `before` until then. Notes the file has got since are kept as well: `both`
 * says they were for the same paragraphs. Null when the slide is gone.
 */
export function changeSlideNotes(source: string, seen: readonly string[], index: number, before: string, html: string): { source: string; html: string; both: boolean } | null {
	const deck = readSlideDeck(source);
	const at = deck ? placeOfSlide(deck.slides, seen, index) : -1;
	if (!deck || at < 0) return null;
	const { gaps, slides } = deck;
	const merged = mergeNotes(before, html, slideNotes(slides[at]!));
	const written = writeSlideNotes(slides[at]!, merged.html, lineAt(gaps[at]!));
	if (written === null) return null;
	const next = sourceOf({ gaps, slides: slides.map((slide, i) => (i === at ? written : slide)) });
	return readSlideDeck(next)?.slides.length === slides.length ? { source: next, html: slideNotes(written), both: merged.both } : null;
}

/** The break and indent a slide stands at, from the gap before it. */
const lineAt = (gap: string) => /\r?\n[ \t]*$/.exec(gap)?.[0] ?? "\n";

/** One change to the slide seen at `index`. */
export type SlideChange =
	| { kind: "add"; title: string; text: string }
	| { kind: "duplicate" }
	| { kind: "delete" }
	| { kind: "move"; by: number };

/** The source with the change made and the slide to show after it, or null when it cannot be made. */
export function changeSlide(source: string, index: number, slide: string, change: SlideChange): { source: string; index: number } | null {
	const deck = readSlideDeck(source);
	const at = deck ? findSlide(deck, index, slide) : -1;
	if (!deck || at < 0) return null;
	const gaps = [...deck.gaps];
	const slides = [...deck.slides];
	if (change.kind === "move") {
		const to = at + change.by;
		if (to < 0 || to >= slides.length) return null;
		slides.splice(to, 0, ...slides.splice(at, 1));
		return { source: sourceOf({ gaps, slides }), index: to };
	}
	if (change.kind === "delete") {
		if (slides.length === 1) return null;
		slides.splice(at, 1);
		const [before, after] = gaps.splice(at, 2);
		gaps.splice(at, 0, before!.trimEnd() + after!);
		return { source: sourceOf({ gaps, slides }), index: Math.min(at, slides.length - 1) };
	}
	const line = lineAt(gaps[at]!);
	gaps.splice(at + 1, 0, line);
	slides.splice(at + 1, 0, change.kind === "duplicate" ? slides[at]! : blankSlide(slides[at]!, line, change));
	return { source: sourceOf({ gaps, slides }), index: at + 1 };
}

/** An empty slide in the look of the one it follows. */
function blankSlide(slide: string, line: string, { title, text }: { title: string; text: string }): string {
	const [tag] = sourceTags(slide);
	const open = slide.slice(0, tag!.end).replace(/\sid\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, "");
	return `${open}${line}  <h1>${escapeText(title)}</h1>${line}  <p>${escapeText(text)}</p>${line}</section>`;
}

/** What the deck's bottom bar puts on a slide. */
export type SlideInsert = "text" | "rectangle" | "ellipse" | "line" | "table" | "frame-wide" | "frame-square" | "frame-tall";

const SHAPE_FILL = "#d4d4d8";
const LINE_FILL = "#71717a";

function placed(left: number, top: number, width: number, height: number | null, rest: string): string {
	return `position: absolute; left: ${left}px; top: ${top}px; width: ${width}px;${height === null ? "" : ` height: ${height}px;`} margin: 0; ${rest}`;
}

function insertMarkup(kind: SlideInsert, text: string, line: string): string {
	if (kind === "text") return `<p style="${placed(760, 480, 400, null, "font-size: 64px")}">${escapeText(text)}</p>`;
	if (kind === "rectangle") return `<div style="${placed(760, 340, 400, 400, `background-color: ${SHAPE_FILL}`)}"></div>`;
	if (kind === "ellipse") return `<div style="${placed(760, 340, 400, 400, `background-color: ${SHAPE_FILL}; border-radius: 50%`)}"></div>`;
	if (kind === "line") return `<div style="${placed(660, 536, 600, 8, `background-color: ${LINE_FILL}`)}"></div>`;
	if (kind === "table") {
		const cell = `<td style="border: 2px solid ${LINE_FILL}; padding: 16px 24px; height: 48px"></td>`;
		const row = `${line}    <tr>${cell}${cell}${cell}</tr>`;
		return `<table style="${placed(560, 390, 800, null, "border-collapse: collapse; font-size: 32px")}">${row}${row}${row}${line}  </table>`;
	}
	const [width, height] = kind === "frame-wide" ? [640, 360] : kind === "frame-square" ? [400, 400] : [360, 640];
	return `<div style="${placed((1920 - width) / 2, (1080 - height) / 2, width, height, `border: 4px solid ${LINE_FILL}; box-sizing: border-box`)}"></div>`;
}

/** New markup, last on its slide, above whatever on the slide was brought forward with a z-index. */
function onTop(markup: string, slide: string): string {
	const section = new DOMParser().parseFromString(slide, "text/html").body.firstElementChild;
	const top = Math.max(0, ...Array.from(section?.children ?? [], (child) => Number.parseInt((child as HTMLElement).style?.zIndex ?? "", 10) || 0));
	return top > 0 ? markup.replace(/^(<[a-z]+ style=")([^"]*)"/, `$1$2; z-index: ${top + 1}"`) : markup;
}

/** The source with something new at the end of the slide seen at `index`, and that element's path, or null when it cannot be put there. */
export function insertOnSlide(source: string, index: number, slide: string, kind: SlideInsert, text: string): { source: string; path: string } | null {
	const deck = readSlideDeck(source);
	const at = deck ? findSlide(deck, index, slide) : -1;
	if (!deck || at < 0) return null;
	const current = deck.slides[at]!;
	const close = current.search(/<\/section\s*>$/i);
	if (close < 0) return null;
	const line = /\r?\n[ \t]*$/.exec(deck.gaps[at]!)?.[0] ?? "\n";
	const slides = [...deck.slides];
	slides[at] = `${current.slice(0, close).trimEnd()}${line}  ${onTop(insertMarkup(kind, text, line), current)}${line}${current.slice(close)}`;
	const next = sourceOf({ gaps: deck.gaps, slides });
	const { body } = new DOMParser().parseFromString(next, "text/html");
	const added = Array.from(body.children).filter((element) => element.matches("section[data-slide]"))[at]?.lastElementChild;
	const path = added ? framePathOf(added, body) : null;
	return path ? { source: next, path } : null;
}

/** The slides a person wrote as "1-3, 5", as indexes in the deck's order, or null when it names none or one past the end. */
export function readSlideRange(text: string, count: number): number[] | null {
	const wanted = new Set<number>();
	for (const part of text.split(/[,;、，]/)) {
		if (!part.trim()) continue;
		const [, from, to] = /^\s*(\d{1,6})(?:\s*[-–]\s*(\d{1,6}))?\s*$/.exec(part) ?? [];
		const first = Number(from);
		const last = Number(to ?? from);
		if (!from || first < 1 || last < first || last > count) return null;
		for (let number = first; number <= last; number += 1) wanted.add(number - 1);
	}
	return wanted.size ? [...wanted].sort((a, b) => a - b) : null;
}
