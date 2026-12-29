import { escapeText, sourceTags } from "./artifact-text-edits";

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

/** Where the slide seen at `index` as `slide` is now, or -1 when the file changed too much to tell. */
function findSlide({ slides }: SlideDeck, index: number, slide: string): number {
	if (slides[index] === slide) return index;
	const found = slides.indexOf(slide);
	return found >= 0 && slides.indexOf(slide, found + 1) < 0 ? found : -1;
}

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
	const line = /\r?\n[ \t]*$/.exec(gaps[at]!)?.[0] ?? "\n";
	gaps.splice(at + 1, 0, line);
	slides.splice(at + 1, 0, change.kind === "duplicate" ? slide : blankSlide(slide, line, change));
	return { source: sourceOf({ gaps, slides }), index: at + 1 };
}

/** An empty slide in the look of the one it follows. */
function blankSlide(slide: string, line: string, { title, text }: { title: string; text: string }): string {
	const [tag] = sourceTags(slide);
	const open = slide.slice(0, tag!.end).replace(/\sid\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/i, "");
	return `${open}${line}  <h1>${escapeText(title)}</h1>${line}  <p>${escapeText(text)}</p>${line}</section>`;
}
