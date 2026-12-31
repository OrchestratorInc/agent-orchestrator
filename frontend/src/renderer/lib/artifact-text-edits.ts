/** One text node changed on a page: its element's path, its turn among that element's texts, and its text before and after. */
export type ArtifactTextChange = { path: string; turn: number; before: string; after: string };

type SourceText = { start: number; coreStart: number; coreEnd: number; end: number };
type PageText = SourceText & { path: string; turn: number; text: string };

const SPACE = " \\t\\n\\f\\r";
const LEADING_SPACE = new RegExp(`^[${SPACE}]*`);
const NOT_SPACE = new RegExp(`[^${SPACE}]`);
const MARKER = /\uE000(\d+)\uE001/g;
/** Elements whose content is not markup, or not shown as the page's text. */
const RAW_ELEMENTS = new Set(["script", "style", "textarea", "title", "noscript", "iframe", "xmp", "noembed", "noframes"]);

function trailingSpace(text: string): string {
	let end = text.length;
	while (end > 0 && " \t\n\f\r".includes(text[end - 1]!)) end -= 1;
	return text.slice(end);
}

function tagEnd(source: string, from: number): number {
	let quote = "";
	let valueNext = false;
	for (let i = from; i < source.length; i += 1) {
		const char = source[i]!;
		if (quote) {
			if (char === quote) quote = "";
		} else if (char === ">") return i + 1;
		else if (valueNext && (char === '"' || char === "'")) {
			quote = char;
			valueNext = false;
		} else if (char === "=") valueNext = true;
		else if (NOT_SPACE.test(char)) valueNext = false;
	}
	return source.length;
}

function endAfter(source: string, text: string, from: number): number {
	const at = source.indexOf(text, from);
	return at < 0 ? source.length : at + text.length;
}

type SourceTag = { start: number; end: number; name: string; closing: boolean };

/** The source's tags, comments and declarations in order. One whose content is not markup, such as a script, runs to the end of its closing tag. */
export function* sourceTags(source: string): Generator<SourceTag> {
	// ASCII only, as HTML names are: `İ` in lower case is longer, and would shift every place after it.
	const lower = source.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
	let at = source.indexOf("<");
	while (at >= 0) {
		const next = source[at + 1] ?? "";
		const closing = next === "/";
		if (!/[a-z!?]/i.test(next) && !(closing && /[a-z]/i.test(source[at + 2] ?? ""))) {
			at = source.indexOf("<", at + 1);
			continue;
		}
		let end: number;
		let name = "";
		if (next === "!" || next === "?") end = source.startsWith("<!--", at) ? endAfter(source, "-->", at + 4) : endAfter(source, ">", at);
		else {
			end = tagEnd(source, at + 1);
			name = /^[^\s/>]+/.exec(lower.slice(at + (closing ? 2 : 1), at + 20))?.[0] ?? "";
			if (!closing && RAW_ELEMENTS.has(name)) {
				const close = lower.indexOf(`</${name}`, end);
				end = close < 0 ? source.length : tagEnd(source, close + 2);
			}
		}
		yield { start: at, end, name, closing };
		at = source.indexOf("<", end);
	}
}

/** Every stretch of text between the source's tags that is more than whitespace. */
function sourceTexts(source: string): SourceText[] {
	const texts: SourceText[] = [];
	let textStart = 0;
	const endText = (end: number) => {
		const raw = source.slice(textStart, end);
		if (!NOT_SPACE.test(raw)) return;
		texts.push({
			start: textStart,
			coreStart: textStart + LEADING_SPACE.exec(raw)![0].length,
			coreEnd: end - trailingSpace(raw).length,
			end,
		});
	};
	for (const tag of sourceTags(source)) {
		endText(tag.start);
		textStart = tag.end;
	}
	endText(source.length);
	return texts;
}

/** As the page's own pathOf (comment_mode.js) writes it. */
function pathOf(element: Element, body: HTMLElement): string {
	const steps: string[] = [];
	for (let el: Element | null = element; el && el !== body; el = el.parentElement) {
		let position = 1;
		for (let other = el.previousElementSibling; other; other = other.previousElementSibling) if (other.localName === el.localName) position += 1;
		steps.unshift(`${el.localName}:${position}`);
	}
	return ["body", ...steps].join(">");
}

/**
 * The page's texts with where each is in the source. The browser's own parser
 * places them: each stretch of source text carries a marker through it.
 */
function pageTexts(source: string): PageText[] {
	const texts = sourceTexts(source);
	let marked = "";
	let from = 0;
	texts.forEach((text, index) => {
		marked += `${source.slice(from, text.coreStart)}\uE000${index}\uE001`;
		from = text.coreStart;
	});
	const { body } = new DOMParser().parseFromString(marked + source.slice(from), "text/html");
	const walker = body.ownerDocument.createTreeWalker(body, NodeFilter.SHOW_TEXT);
	const turns = new Map<Element, number>();
	const paths = new Map<Element, string>();
	const found: PageText[] = [];
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const data = (node as Text).data;
		const parent = node.parentElement;
		if (!parent || !NOT_SPACE.test(data)) continue;
		const turn = turns.get(parent) ?? 0;
		turns.set(parent, turn + 1);
		const markers = Array.from(data.matchAll(MARKER));
		const text = markers.length === 1 ? texts[Number(markers[0]![1])] : undefined;
		if (!text) continue;
		const path = paths.get(parent) ?? pathOf(parent, body);
		paths.set(parent, path);
		found.push({ ...text, path, turn, text: data.replace(MARKER, "") });
	}
	return found;
}

export function escapeText(text: string): string {
	return text.replaceAll("\0", "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\u00a0/g, "&nbsp;");
}

const lastStep = (path: string) => path.slice(path.lastIndexOf(">") + 1).split(":")[0];

/**
 * The page's source with the changed texts written in, everything else kept as
 * it was. Null when a text is not in the source where the page has it, nor
 * once anywhere in the same kind of element: a script made or moved it.
 * `strict`, for a newer file than the page's: only at the exact place, and only
 * while no other text in that kind of element reads the same, so an element that
 * moved into the place cannot be written instead.
 */
export function applyArtifactTextChanges(source: string, changes: readonly ArtifactTextChange[], strict = false): string | null {
	const texts = pageTexts(source);
	const edits = new Map<PageText, ArtifactTextChange>();
	for (const change of changes) {
		let place = texts.find((text) => text.path === change.path && text.turn === change.turn && text.text === change.before);
		const alike = texts.filter((text) => text.text === change.before && lastStep(text.path) === lastStep(change.path));
		if (strict && (!place || alike.length !== 1)) return null;
		if (!place) {
			if (alike.length !== 1) return null;
			place = alike[0]!;
		}
		if (edits.has(place)) return null;
		edits.set(place, change);
	}
	let result = source;
	for (const [place, { before, after }] of Array.from(edits).sort(([a], [b]) => b.start - a.start)) {
		const lead = LEADING_SPACE.exec(before)![0];
		const trail = trailingSpace(before);
		const keepsLead = after.startsWith(lead);
		const kept = keepsLead ? after.slice(lead.length) : after;
		const keepsTrail = kept.endsWith(trail);
		const text = keepsTrail ? kept.slice(0, kept.length - trail.length) : kept;
		result = result.slice(0, keepsLead ? place.coreStart : place.start) + escapeText(text) + result.slice(keepsTrail ? place.coreEnd : place.end);
	}
	return result;
}
