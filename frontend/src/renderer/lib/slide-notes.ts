import { escapeText, sourceTags } from "./artifact-text-edits";

/** One stretch of a line in one style; a line break is a run holding only "\n". */
type Run = { text: string; bold: boolean; italic: boolean };
type Range = { start: number; inner: number; close: number; end: number };

const NOTES_ATTRIBUTE = /\sdata-notes(?=[\s=/>])/i;
const HIDDEN = new Set(["script", "style", "template", "noscript", "iframe", "object", "svg", "math", "title", "textarea"]);
const BLOCKS = new Set(["address", "article", "aside", "blockquote", "dd", "div", "dl", "dt", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "li", "main", "nav", "p", "pre", "section", "table", "tbody", "td", "tfoot", "th", "thead", "tr"]);

/** The slide's notes element: undefined when it has none, null when it never closes. */
function notesRange(slide: string): Range | null | undefined {
	let open: { start: number; end: number } | undefined;
	let depth = 0;
	for (const tag of sourceTags(slide)) {
		if (tag.name !== "template") continue;
		if (!open) {
			if (tag.closing || !NOTES_ATTRIBUTE.test(slide.slice(tag.start, tag.end))) continue;
			open = tag;
			depth = 1;
			continue;
		}
		depth += tag.closing ? -1 : 1;
		if (depth === 0) return { start: open.start, inner: open.end, close: tag.start, end: tag.end };
	}
	return open ? null : undefined;
}

/** A slide's notes as clean HTML, "" when it has none. */
export function slideNotes(slide: string): string {
	const range = notesRange(slide);
	return range ? cleanNotes(slide.slice(range.inner, range.close)) : "";
}

/** The slide as it is drawn: without its notes element and the space before it. */
export function withoutNotes(slide: string): string {
	const range = notesRange(slide);
	return range ? slide.slice(0, range.start).trimEnd() + slide.slice(range.end) : slide;
}

/** The slide with its notes replaced, or null when they cannot be written there. `line` is the break and indent the slide stands at. */
export function writeSlideNotes(slide: string, html: string, line: string): string | null {
	const range = notesRange(slide);
	if (range === null) return null;
	const blocks = noteBlocks(html);
	if (!blocks.length) return withoutNotes(slide);
	const element = `<template data-notes>${blocks.map((block) => `${line}    ${block}`).join("")}${line}  </template>`;
	if (range) return slide.slice(0, range.start) + element + slide.slice(range.end);
	const close = slide.search(/<\/section\s*>$/i);
	return close < 0 ? null : `${slide.slice(0, close).trimEnd()}${line}  ${element}${line}${slide.slice(close)}`;
}

/**
 * Notes as paragraphs and lists of plain, bold and italic text, and nothing
 * else: no attribute and no other element gets through, so the result is safe
 * to put in the app's own document.
 */
export function cleanNotes(html: string): string {
	return noteBlocks(html).join("");
}

function noteBlocks(html: string): string[] {
	const blocks = blocksIn(new DOMParser().parseFromString(html, "text/html").body);
	const blank = (block: string | undefined) => block === "<p><br></p>";
	while (blank(blocks[0])) blocks.shift();
	while (blank(blocks.at(-1))) blocks.pop();
	return blocks;
}

const isList = (node: Node): node is HTMLElement => node instanceof HTMLElement && (node.localName === "ul" || node.localName === "ol");

function blocksIn(parent: Node): string[] {
	const blocks: string[] = [];
	let runs: Run[] = [];
	const endLine = () => {
		const line = writeRuns(runs);
		if (line) blocks.push(`<p>${line}</p>`);
		else if (runs.some((run) => run.text === "\n")) blocks.push("<p><br></p>");
		runs = [];
	};
	for (const node of parent.childNodes) {
		if (isList(node)) {
			endLine();
			const list = writeList(node);
			if (list) blocks.push(list);
		} else if (node instanceof HTMLElement && BLOCKS.has(node.localName)) {
			endLine();
			blocks.push(...blocksIn(node));
		} else readRuns(node, false, false, runs);
	}
	endLine();
	return blocks;
}

function writeList(list: HTMLElement): string {
	const items: string[] = [];
	for (const node of list.childNodes) {
		if (isList(node)) {
			// Indenting an item in the editor leaves its list beside the item above, not in it.
			const nested = writeList(node);
			const above = items.pop();
			if (nested) items.push(above ? above.replace(/<\/li>$/, () => `${nested}</li>`) : `<li>${nested}</li>`);
			else if (above) items.push(above);
			continue;
		}
		const runs: Run[] = [];
		const nested: string[] = [];
		const read = (parent: Node) => {
			for (const child of parent.childNodes) {
				if (isList(child)) nested.push(writeList(child));
				else if (child instanceof HTMLElement && BLOCKS.has(child.localName)) {
					if (runs.length) runs.push({ text: "\n", bold: false, italic: false });
					read(child);
				} else readRuns(child, false, false, runs);
			}
		};
		if (node instanceof HTMLElement) read(node);
		else readRuns(node, false, false, runs);
		const line = writeRuns(runs) + nested.join("");
		if (line) items.push(`<li>${line}</li>`);
	}
	return items.length ? `<${list.localName}>${items.join("")}</${list.localName}>` : "";
}

function readRuns(node: Node, bold: boolean, italic: boolean, runs: Run[]): void {
	if (node instanceof Text) {
		const text = node.data.replace(/[ \t\n\f\r]+/g, " ");
		const last = runs.at(-1);
		if (last && last.text !== "\n" && last.bold === bold && last.italic === italic) last.text += text;
		else if (text) runs.push({ text, bold, italic });
		return;
	}
	if (!(node instanceof HTMLElement) || HIDDEN.has(node.localName)) return;
	if (node.localName === "br") {
		runs.push({ text: "\n", bold: false, italic: false });
		return;
	}
	const { fontStyle, fontWeight } = node.style;
	const heavy = fontWeight ? fontWeight === "bold" || Number(fontWeight) >= 600 : bold || node.localName === "b" || node.localName === "strong";
	const slanted = fontStyle ? fontStyle === "italic" : italic || node.localName === "i" || node.localName === "em";
	for (const child of node.childNodes) readRuns(child, heavy, slanted, runs);
}

/** A line's markup without space or breaks at its ends, "" when it holds nothing. */
function writeRuns(runs: readonly Run[]): string {
	const blank = (run: Run | undefined) => run !== undefined && !/[^ \n]/.test(run.text);
	let from = 0;
	let to = runs.length;
	while (from < to && blank(runs[from])) from += 1;
	while (to > from && blank(runs[to - 1])) to -= 1;
	return runs.slice(from, to).map(({ text, bold, italic }, i, kept) => {
		if (text === "\n") return "<br>";
		let shown = i === 0 ? text.replace(/^ +/, "") : text;
		if (i === kept.length - 1) shown = shown.replace(/ +$/, "");
		let markup = escapeText(shown);
		if (italic) markup = `<i>${markup}</i>`;
		return bold ? `<b>${markup}</b>` : markup;
	}).join("");
}
