import { escapeText, sourceTags } from "./artifact-text-edits";
import { elementAtPath } from "./canvas-design";

/** An element on a page, as the page names it: its comments path and its tag. */
export type SourceTarget = { path: string; tag: string };
/** Inline style to set; an empty value removes the property. */
export type SourceStyle = Readonly<Record<string, string | undefined>>;

type Tag = { start: number; end: number; name: string; closing: boolean };
type Attribute = { name: string; start: number; end: number; value: string };

const MARK = "data-ao-source-at";
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);

/** The start tag in the source that the browser makes the element at `target` from, or null when a script or the parser made it. */
function findTag(source: string, target: SourceTarget): { tags: Tag[]; at: number; element: Element } | null {
	const tags = [...sourceTags(source)];
	let marked = "";
	let from = 0;
	tags.forEach((tag, index) => {
		if (tag.closing || !tag.name) return;
		const after = tag.start + 1 + tag.name.length;
		marked += `${source.slice(from, after)} ${MARK}="${index}"`;
		from = after;
	});
	const doc = new DOMParser().parseFromString(marked + source.slice(from), "text/html");
	const element = elementAtPath(doc, target.path);
	const at = Number(element?.getAttribute(MARK) ?? Number.NaN);
	if (!element || element.localName !== target.tag || !Number.isSafeInteger(at) || tags[at]?.name !== target.tag) return null;
	return { tags, at, element };
}

export function attributesOf(source: string, tag: Tag): Attribute[] {
	const attributes: Attribute[] = [];
	let i = tag.start + 1 + tag.name.length;
	const close = source.lastIndexOf(">", tag.end);
	while (i < close) {
		while (i < close && /[\s/]/.test(source[i]!)) i += 1;
		if (i >= close) break;
		const start = i;
		while (i < close && !/[\s=/>]/.test(source[i]!)) i += 1;
		const name = source.slice(start, i).toLowerCase();
		let j = i;
		while (j < close && /\s/.test(source[j]!)) j += 1;
		let value = "";
		if (source[j] === "=") {
			j += 1;
			while (j < close && /\s/.test(source[j]!)) j += 1;
			const quote = source[j];
			if (quote === '"' || quote === "'") {
				const end = source.indexOf(quote, j + 1);
				value = source.slice(j + 1, end < 0 ? close : end);
				j = end < 0 ? close : end + 1;
			} else {
				const valueStart = j;
				while (j < close && !/[\s>]/.test(source[j]!)) j += 1;
				value = source.slice(valueStart, j);
			}
			i = j;
		}
		if (name) attributes.push({ name, start, end: i, value: decode(value) });
		if (i === start) i += 1;
	}
	return attributes;
}

const OTHER_ENTITY = /&(?!(?:quot|#39|apos|lt|gt|amp);)[#a-z]/i;
const decode = (value: string) => OTHER_ENTITY.test(value) ? decodeAny(value) : value.replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
function decodeAny(value: string): string {
	const page = new DOMParser().parseFromString(`<i title="${value.replace(/"/g, "&quot;")}"></i>`, "text/html");
	return page.querySelector("i")?.getAttribute("title") ?? value;
}
export const encode = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");

/** Declarations split on semicolons outside quotes and brackets, such as a data: URL's. */
function declarations(style: string): [string, string][] {
	const out: [string, string][] = [];
	let depth = 0;
	let quote = "";
	let start = 0;
	const take = (end: number) => {
		const text = style.slice(start, end);
		const colon = text.indexOf(":");
		const name = text.slice(0, colon).trim();
		if (colon > 0) out.push([name.startsWith("--") ? name : name.toLowerCase(), text.slice(colon + 1).trim()]);
		start = end + 1;
	};
	for (let i = 0; i < style.length; i += 1) {
		const char = style[i]!;
		if (quote) {
			if (char === quote) quote = "";
		} else if (char === '"' || char === "'") quote = char;
		else if (char === "(") depth += 1;
		else if (char === ")") depth = Math.max(0, depth - 1);
		else if (char === ";" && depth === 0) take(i);
	}
	take(style.length);
	return out;
}

export function mergeStyle(current: string, change: SourceStyle): string {
	let merged = declarations(current);
	for (const [prop, value] of Object.entries(change)) {
		if (value === undefined) continue;
		const last = merged.map(([name]) => name).lastIndexOf(prop);
		if (value && last < 0) merged.push([prop, value]);
		else merged = merged.flatMap((each, index): [string, string][] => (each[0] !== prop ? [each] : value && index === last ? [[prop, value]] : []));
	}
	return merged.map(([prop, value]) => `${prop}: ${value}`).join("; ");
}

/**
 * The source with only the target's start tag changed: its inline style merged
 * with `style`, and each of `attributes` set, or removed when null. Everything
 * else keeps its characters. Null when the target is not in the source.
 */
export function setSourceAttributes(source: string, target: SourceTarget, change: { style?: SourceStyle; attributes?: Readonly<Record<string, string | null>> }): string | null {
	const found = findTag(source, target);
	if (!found) return null;
	const tag = found.tags[found.at]!;
	const attributes = attributesOf(source, tag);
	const wanted = new Map(Object.entries(change.attributes ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
	if (change.style) {
		const style = mergeStyle(attributes.find((attribute) => attribute.name === "style")?.value ?? "", change.style);
		wanted.set("style", style || null);
	}
	const edits: { start: number; end: number; text: string }[] = [];
	for (const [name, value] of wanted) {
		const attribute = attributes.find((each) => each.name === name);
		if (attribute) {
			if (value === null) {
				let start = attribute.start;
				while (start > tag.start && /\s/.test(source[start - 1]!)) start -= 1;
				edits.push({ start, end: attribute.end, text: "" });
			} else edits.push({ start: attribute.start, end: attribute.end, text: `${name}="${encode(value)}"` });
		} else if (value !== null) {
			const close = source.lastIndexOf(">", tag.end);
			const at = source[close - 1] === "/" ? close - 1 : close;
			edits.push({ start: at, end: at, text: ` ${name}="${encode(value)}"` });
		}
	}
	let result = source;
	for (const edit of edits.sort((a, b) => b.start - a.start)) result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
	return result;
}

/** Where the element whose start tag is `tags[at]` ends: after its own closing tag, with where that tag starts; the start tag alone for a void element. Null when it never closes, or the page closes it elsewhere. */
function extentOf(source: string, { tags, at, element }: { tags: Tag[]; at: number; element: Element }): { end: number; inner: number } | null {
	const open = tags[at]!;
	if (VOID.has(open.name) || source[open.end - 2] === "/") return { end: open.end, inner: open.end };
	// A raw element (a script, a style) runs to its own closing tag already.
	const raw = source.slice(open.start, open.end).toLowerCase().lastIndexOf(`</${open.name}`);
	if (raw > 0) return { end: open.end, inner: open.start + raw };
	let depth = 0;
	for (let i = at + 1; i < tags.length; i += 1) {
		const tag = tags[i]!;
		if (tag.name !== open.name) continue;
		if (!tag.closing) depth += 1;
		else if (depth === 0) return holdsExactly(element, at, i) ? { end: tag.end, inner: tag.start } : null;
		else depth -= 1;
	}
	return null;
}

/**
 * Whether the page's element holds the start tags between its own and the
 * closing tag at `close`, and no others. An end tag the source leaves out, as
 * in <p>a<p>b</p></p>, closes it earlier than the tags count.
 */
function holdsExactly(element: Element, at: number, close: number): boolean {
	for (const each of element.ownerDocument.querySelectorAll(`[${MARK}]`)) {
		const index = Number(each.getAttribute(MARK));
		if (index !== at && (index > at && index < close) !== element.contains(each)) return false;
	}
	return true;
}

/** The source without the target element, from its start tag to the end of its own closing tag, and the line it stood on when it was alone there. Null when it cannot be found exactly. */
export function removeSourceElement(source: string, target: SourceTarget): string | null {
	const found = findTag(source, target);
	const extent = found && extentOf(source, found);
	if (!found || !extent) return null;
	let start = found.tags[found.at]!.start;
	let end = extent.end;
	const before = /\n[ \t]*$/.exec(source.slice(0, start));
	const after = /^[ \t]*(?=\n)/.exec(source.slice(end));
	if (before && after) {
		start -= before[0].length;
		end += after[0].length;
	}
	return source.slice(0, start) + source.slice(end);
}

/** Whether an empty element is the same one in a newer source: its slide and its equals kept their places, or only its slide changed. */
function keepsElement(older: string, newer: string, path: string): boolean {
	const placed = [older, newer].map((source) => {
		const doc = new DOMParser().parseFromString(source, "text/html");
		const element = elementAtPath(doc, path);
		const slides = [...doc.body.children];
		const at = slides.findIndex((slide) => slide.contains(element));
		const start = (element?.cloneNode(false) as Element | undefined)?.outerHTML;
		const alike = element ? [...slides[at]?.querySelectorAll(element.localName) ?? []].filter((each) => !each.innerHTML.trim() && (each.cloneNode(false) as Element).outerHTML === start).length : 0;
		return { alike, at, slides: slides.map((slide) => slide.outerHTML), start };
	});
	const [was, now] = placed as [typeof placed[number], typeof placed[number]];
	if (was.at < 0 || was.at !== now.at) return false;
	if (was.slides[was.at] === now.slides[now.at]) {
		const same = [was, now].map(({ slides }) => slides.flatMap((slide, index) => slide === was.slides[was.at] ? [index] : []).join());
		return same[0] === same[1];
	}
	return was.start === now.start && was.alike === 1 && now.alike === 1 && was.slides.length === now.slides.length
		&& was.slides.every((slide, index) => index === was.at || slide === now.slides[index]);
}

/**
 * The source with text written into the target, which holds nothing but space. Null when it holds more, or cannot be found.
 * `older`, for a newer file than the page's: the page's source, which must show that the path still means the same element.
 */
export function fillSourceElement(source: string, target: SourceTarget, text: string, older?: string): string | null {
	if (older !== undefined && !keepsElement(older, source, target.path)) return null;
	const found = findTag(source, target);
	const extent = found && extentOf(source, found);
	if (!found || !extent) return null;
	const start = found.tags[found.at]!.end;
	if (extent.inner < start || source.slice(start, extent.inner).trim()) return null;
	return source.slice(0, start) + escapeText(text) + source.slice(extent.inner);
}
