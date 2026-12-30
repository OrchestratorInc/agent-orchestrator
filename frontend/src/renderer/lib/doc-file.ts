import { Mark, type Attrs, type Node } from "prosemirror-model";
import { escapeText, sourceTags } from "./artifact-text-edits";
import { docSchema, EMPHASIS_TAGS, PLAIN_INLINE, STRIKE_TAGS, STRONG_TAGS, type ExtraAttributes } from "./doc-schema";

/**
 * A document's source cut at the blocks straight inside its body. `gaps[i]`
 * comes before `blocks[i]`, and the last gap after the last block, so there is
 * always one more. `nodes[i]` is what the editor shows for `blocks[i]`.
 */
export type DocFile = { source: string; head: string; gaps: string[]; blocks: string[]; nodes: Node[]; tail: string };

type Tag = { start: number; end: number; name: string; closing: boolean };
type Span = { start: number; end: number; tag: number };

const { marks, nodes } = docSchema;
const MARK = "data-ao-doc-at";
const VOID = new Set(["area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "source", "track", "wbr"]);
/** Shows nothing on the page: kept between the blocks. */
const UNSEEN = new Set(["script", "style", "link", "meta", "template", "noscript"]);
const SPACE = /[ \t\n\r\f]+/g;
const CHILD_INDENT = "  ";

/** The exact source of each node read from a file or written into one. Nodes never change, so theirs does not either. */
const sources = new WeakMap<Node, string>();

/** Matched by hand in the source, so the browser's parser has the last word (`matchesPage`). */
function cut(source: string): { bodyStart: number; bodyEnd: number; spans: Span[]; tags: Tag[] } | null {
	const tags = [...sourceTags(source)];
	const body = tags.findIndex((tag) => tag.name === "body" && !tag.closing);
	if (body < 0) return null;
	const spans: Span[] = [];
	const bodyStart = tags[body]!.end;
	let bodyEnd = source.length;
	let from = bodyStart;
	const blank = (end: number) => !/[^ \t\n\r\f]/.test(source.slice(from, end));
	let i = body + 1;
	for (; i < tags.length; i += 1) {
		const tag = tags[i]!;
		if (!blank(tag.start)) return null;
		if (tag.closing) {
			if (tag.name !== "body" && tag.name !== "html") return null;
			bodyEnd = tag.start;
			break;
		}
		if (!tag.name) {
			from = tag.end;
			continue;
		}
		let close = i;
		if (!VOID.has(tag.name) && !/^<\/[^>]*>$/.test(source.slice(source.lastIndexOf("<", tag.end - 1), tag.end))) {
			let depth = 1;
			while (depth > 0) {
				close += 1;
				const next = tags[close];
				if (!next) return null;
				if (next.name === tag.name) depth += next.closing ? -1 : 1;
			}
		}
		if (!UNSEEN.has(tag.name)) spans.push({ start: tag.start, end: tags[close]!.end, tag: i });
		from = tags[close]!.end;
		i = close;
	}
	if (i === tags.length && !blank(source.length)) return null;
	return { bodyStart, bodyEnd, spans, tags };
}

/** Where each element inside `span` ends, by its tag's index, or null when one is not closed by its own tag. */
function innerEnds(source: string, tags: Tag[], span: Span): Map<number, number> | null {
	const ends = new Map<number, number>();
	const open: number[] = [];
	for (let i = span.tag; i < tags.length && tags[i]!.start < span.end; i += 1) {
		const tag = tags[i]!;
		if (!tag.name) continue;
		if (tag.closing) {
			const at = open.pop();
			if (at === undefined || tags[at]!.name !== tag.name) return null;
			ends.set(at, tag.end);
		} else if (VOID.has(tag.name) || source.startsWith("</", source.lastIndexOf("<", tag.end - 1))) ends.set(i, tag.end);
		else open.push(i);
	}
	return open.length ? null : ends;
}

/** The document in `source`, or null when it is not one whose blocks can be told apart. */
export function readDoc(source: string): DocFile | null {
	const found = cut(source);
	if (!found) return null;
	const { bodyEnd, bodyStart, spans, tags } = found;
	let marked = "";
	let from = 0;
	tags.forEach((tag, index) => {
		if (tag.closing || !tag.name) return;
		const after = tag.start + 1 + tag.name.length;
		marked += `${source.slice(from, after)} ${MARK}="${index}"`;
		from = after;
	});
	const { body } = new DOMParser().parseFromString(marked + source.slice(from), "text/html");
	const elements = Array.from(body.children).filter((element) => !UNSEEN.has(element.localName));
	const matches = elements.length === spans.length && elements.every((element, i) => element.getAttribute(MARK) === String(spans[i]!.tag))
		&& Array.from(body.childNodes).every((node) => node.nodeType !== window.Node.TEXT_NODE || !(node.nodeValue ?? "").replace(SPACE, ""));
	if (!matches) return null;
	const file: DocFile = { source, head: source.slice(0, bodyStart), gaps: [], blocks: [], nodes: [], tail: source.slice(bodyEnd) };
	let at = bodyStart;
	spans.forEach((span, i) => {
		const block = source.slice(span.start, span.end);
		const node = readBlock(elements[i]!, source, tags, innerEnds(source, tags, span)) ?? nodes.kept!.create({ html: block });
		sources.set(node, block);
		file.gaps.push(source.slice(at, span.start));
		file.blocks.push(block);
		file.nodes.push(node);
		at = span.end;
	});
	file.gaps.push(source.slice(at, bodyEnd));
	return file;
}

/** Thrown for anything the editor would lose, so the whole block stays as it is in the file. */
class Unknown extends Error {}

function extraOf(element: Element, known: readonly string[] = []): ExtraAttributes {
	const entries = Array.from(element.attributes).filter(({ name }) => name !== MARK && !known.includes(name)).map(({ name, value }) => [name, value]);
	return entries.length ? Object.fromEntries(entries) as Record<string, string> : null;
}

/** What the file has, not what the parser put in, such as a table's own body. */
const written = (element: Element) => element.hasAttribute(MARK);

function readBlock(element: Element, source: string, tags: Tag[], ends: Map<number, number> | null): Node | null {
	const remember = (from: Element, node: Node): Node => {
		const at = Number(from.getAttribute(MARK) ?? Number.NaN);
		const end = ends?.get(at);
		if (end !== undefined) sources.set(node, source.slice(tags[at]!.start, end));
		return node;
	};
	const make = (type: string, attrs: Attrs | null, content?: readonly Node[]) => nodes[type]!.createChecked(attrs, content);

	const block = (from: Element): Node => {
		if (!written(from)) throw new Unknown();
		const tag = from.localName;
		const extra = extraOf(from);
		if (tag === "p") return remember(from, make("paragraph", { extra }, inline(from.childNodes)));
		if (/^h[1-6]$/.test(tag)) return remember(from, make("heading", { level: Number(tag[1]), extra }, inline(from.childNodes)));
		if (tag === "hr") return remember(from, make("horizontal_rule", { extra }));
		if (tag === "blockquote") return remember(from, make("blockquote", { extra }, flow(from.childNodes, false)));
		if (tag === "pre") return remember(from, code(from));
		if (tag === "ul" || tag === "ol") return remember(from, list(from));
		if (tag === "table") return remember(from, table(from));
		if (tag === "figure") return remember(from, figure(from));
		if (tag === "img") return remember(from, make("figure", { ...picture(from), imageExtra: extraOf(from, ["src", "alt"]), bare: true }));
		throw new Unknown();
	};

	const picture = (image: Element) => {
		const src = image.getAttribute("src");
		if (!src || !written(image)) throw new Unknown();
		return { src, alt: image.getAttribute("alt") };
	};

	const figure = (from: Element): Node => {
		const [image, caption, ...rest] = elementsOf(from);
		if (image?.localName !== "img" || rest.length || (caption && caption.localName !== "figcaption")) throw new Unknown();
		return make("figure", {
			...picture(image),
			imageExtra: extraOf(image, ["src", "alt"]),
			captionExtra: caption ? extraOf(caption) : null,
			extra: extraOf(from),
		}, caption ? inline(caption.childNodes) : []);
	};

	const code = (from: Element): Node => {
		const only = from.childNodes.length === 1 ? from.firstElementChild : null;
		const coded = only?.localName === "code";
		const holder = coded ? only : from;
		if (holder.firstElementChild || Array.from(holder.childNodes).some((node) => node.nodeType !== window.Node.TEXT_NODE)) throw new Unknown();
		const text = holder.textContent ?? "";
		return make("code_block", { coded, codeExtra: coded ? extraOf(only) : null, extra: extraOf(from) }, text ? [docSchema.text(text)] : []);
	};

	const list = (from: Element): Node => {
		const items = elementsOf(from);
		if (!items.length || items.some((item) => item.localName !== "li" || !written(item))) throw new Unknown();
		if (from.localName === "ul" && items.every((item) => checkbox(item) !== null)) {
			return make("check_list", { extra: extraOf(from) }, items.map((item) => {
				const box = checkbox(item)!;
				return remember(item, make("check_item", { checked: box.hasAttribute("checked"), extra: extraOf(item) }, flow(Array.from(item.childNodes).filter((node) => node !== box), true)));
			}));
		}
		const start = from.getAttribute("start");
		const numbered = from.localName === "ol";
		if (numbered && start !== null && !/^-?\d+$/.test(start)) throw new Unknown();
		return make(numbered ? "ordered_list" : "bullet_list", numbered ? { start: Number(start ?? 1), extra: extraOf(from, ["start"]) } : { extra: extraOf(from) },
			items.map((item) => remember(item, make("list_item", { extra: extraOf(item) }, flow(item.childNodes, true)))));
	};

	/** The plain checkbox an item starts with, or null. */
	const checkbox = (item: Element): Element | null => {
		const first = Array.from(item.childNodes).find((node) => node.nodeType !== window.Node.TEXT_NODE || (node.nodeValue ?? "").replace(SPACE, ""));
		if (first?.nodeType !== window.Node.ELEMENT_NODE) return null;
		const box = first as Element;
		return box.localName === "input" && box.getAttribute("type")?.toLowerCase() === "checkbox" && !extraOf(box, ["type", "checked", "disabled"]) ? box : null;
	};

	const table = (from: Element): Node => {
		let lead = "";
		const rows: Node[] = [];
		const readRow = (row: Element, section: string | null) => {
			const cells = elementsOf(row).map((cell) => {
				if ((cell.localName !== "td" && cell.localName !== "th") || !written(cell)) throw new Unknown();
				const span = (name: string) => {
					const value = cell.getAttribute(name);
					if (value !== null && !/^[1-9]\d{0,2}$/.test(value)) throw new Unknown();
					return Number(value ?? 1);
				};
				return remember(cell, make(cell.localName === "th" ? "table_header" : "table_cell", { colspan: span("colspan"), rowspan: span("rowspan"), extra: extraOf(cell, ["colspan", "rowspan"]) }, flow(cell.childNodes, false)));
			});
			if (!cells.length || !written(row)) throw new Unknown();
			rows.push(remember(row, make("table_row", { section, extra: extraOf(row) }, cells)));
		};
		for (const child of elementsOf(from)) {
			if (child.localName === "tr") readRow(child, null);
			else if (child.localName === "caption" || child.localName === "colgroup") {
				const at = Number(child.getAttribute(MARK) ?? Number.NaN);
				const end = ends?.get(at);
				if (end === undefined || rows.length) throw new Unknown();
				lead += source.slice(tags[at]!.start, end);
			} else if (child.localName === "thead" || child.localName === "tbody" || child.localName === "tfoot") {
				if (extraOf(child)) throw new Unknown();
				for (const row of elementsOf(child)) {
					if (row.localName !== "tr") throw new Unknown();
					readRow(row, written(child) ? child.localName : null);
				}
			} else throw new Unknown();
		}
		return make("table", { extra: extraOf(from), lead }, rows);
	};

	/** The elements inside one that holds nothing else but space. */
	const elementsOf = (from: Element): Element[] => {
		for (const node of Array.from(from.childNodes)) {
			if (node.nodeType !== window.Node.ELEMENT_NODE && (node.nodeType !== window.Node.TEXT_NODE || (node.nodeValue ?? "").replace(SPACE, ""))) throw new Unknown();
		}
		return Array.from(from.children);
	};

	/** What a list item, a cell or a quote holds: text straight in it, blocks, or both. An item starts with a paragraph. */
	const flow = (from: Iterable<ChildNode>, item: boolean): Node[] => {
		const found: Node[] = [];
		let run: ChildNode[] = [];
		const endRun = () => {
			const content = inline(run);
			run = [];
			if (content.length) found.push(make("paragraph", { bare: true }, content));
		};
		for (const node of Array.from(from)) {
			if (node.nodeType === window.Node.ELEMENT_NODE && !isInline(node as Element)) {
				endRun();
				const element = node as Element;
				if (element.localName === "p") {
					if (!written(element)) throw new Unknown();
					found.push(remember(element, make("paragraph", { bare: false, extra: extraOf(element) }, inline(element.childNodes))));
				} else found.push(block(element));
			} else run.push(node);
		}
		endRun();
		if (!found.length || (item && found[0]!.type !== nodes.paragraph)) found.unshift(make("paragraph", { bare: true }));
		return found;
	};

	try {
		return block(element);
	} catch (error) {
		if (error instanceof Unknown || error instanceof RangeError) return null;
		throw error;
	}
}

function isInline(element: Element): boolean {
	const tag = element.localName;
	return tag === "a" || tag === "br" || tag === "img" || tag === "code" || tag === "u" || PLAIN_INLINE.has(tag) || STRONG_TAGS.has(tag) || EMPHASIS_TAGS.has(tag) || STRIKE_TAGS.has(tag);
}

function markOf(element: Element): Mark {
	const tag = element.localName;
	const extra = extraOf(element);
	if (tag === "a") {
		const href = element.getAttribute("href");
		if (href === null) throw new Unknown();
		return marks.link!.create({ href, extra: extraOf(element, ["href"]) });
	}
	if (tag === "code") return marks.code!.create({ extra });
	if (tag === "u") return marks.underline!.create({ extra });
	if (STRONG_TAGS.has(tag)) return marks.strong!.create({ tag, extra });
	if (EMPHASIS_TAGS.has(tag)) return marks.em!.create({ tag, extra });
	if (STRIKE_TAGS.has(tag)) return marks.strike!.create({ tag, extra });
	if (PLAIN_INLINE.has(tag)) return marks.styled!.create({ tag, extra });
	throw new Unknown();
}

/** A run of text as the page shows it: spaces and line breaks in the source are one space, and none at either end of a line. */
function inline(from: Iterable<ChildNode>): Node[] {
	type Piece = { text: string; marks: readonly Mark[] } | { node: Node };
	const pieces: Piece[] = [];
	const visit = (children: Iterable<ChildNode>, active: readonly Mark[]) => {
		for (const node of Array.from(children)) {
			if (node.nodeType === window.Node.TEXT_NODE) {
				pieces.push({ text: (node.nodeValue ?? "").replace(SPACE, " "), marks: active });
				continue;
			}
			if (node.nodeType !== window.Node.ELEMENT_NODE) throw new Unknown();
			const element = node as Element;
			if (!written(element)) throw new Unknown();
			if (element.localName === "br") {
				if (extraOf(element)) throw new Unknown();
				pieces.push({ node: nodes.hard_break!.create(null, null, active) });
			} else if (element.localName === "img") {
				const src = element.getAttribute("src");
				if (!src) throw new Unknown();
				pieces.push({ node: nodes.image!.create({ src, alt: element.getAttribute("alt"), extra: extraOf(element, ["src", "alt"]) }, null, active) });
			} else {
				const mark = markOf(element);
				// The same mark inside itself would come back as one.
				if (active.some((each) => each.eq(mark) || (each.type === mark.type && mark.type !== marks.styled)) || !element.childNodes.length) throw new Unknown();
				const before = pieces.length;
				visit(element.childNodes, mark.addToSet(active));
				if (pieces.length === before || !element.textContent && !element.querySelector("img, br")) throw new Unknown();
			}
		}
	};
	visit(from, Mark.none);
	let spaced = true;
	for (const piece of pieces) {
		if ("node" in piece) {
			spaced = piece.node.type === nodes.hard_break;
			continue;
		}
		if (spaced && piece.text.startsWith(" ")) piece.text = piece.text.slice(1);
		if (piece.text) spaced = piece.text.endsWith(" ");
	}
	let ending = true;
	for (const piece of [...pieces].reverse()) {
		if ("node" in piece) {
			ending = piece.node.type === nodes.hard_break;
			continue;
		}
		if (ending) piece.text = piece.text.replace(/ $/, "");
		if (piece.text) ending = false;
	}
	return pieces.flatMap((piece) => ("node" in piece ? [piece.node] : piece.text ? [docSchema.text(piece.text, piece.marks)] : []));
}

const escapeValue = (value: string) => value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/\u00a0/g, "&nbsp;");

function open(tag: string, ...attributes: (Readonly<Record<string, string | null | undefined>> | null)[]): string {
	const written = attributes.flatMap((each) => Object.entries(each ?? {})).filter(([, value]) => value !== null && value !== undefined);
	return `<${tag}${written.map(([name, value]) => (value === "" && name !== "alt" && name !== "href" ? ` ${name}` : ` ${name}="${escapeValue(value!)}"`)).join("")}>`;
}

function markTags(mark: Mark): [string, string] {
	const { attrs, type } = mark;
	const tag = type === marks.link ? "a" : type === marks.code ? "code" : type === marks.underline ? "u" : attrs.tag as string;
	return [open(tag, type === marks.link ? { href: attrs.href } : null, attrs.extra), `</${tag}>`];
}

/** Text as the page would show it again: spaces it would drop become ones it keeps. */
function inlineSource(parent: Node): string {
	let result = "";
	let active: readonly Mark[] = [];
	const closeTo = (depth: number) => {
		for (let i = active.length - 1; i >= depth; i -= 1) result += markTags(active[i]!)[1];
		active = active.slice(0, depth);
	};
	parent.forEach((child, _offset, index) => {
		let shared = 0;
		while (shared < active.length && shared < child.marks.length && active[shared]!.eq(child.marks[shared]!)) shared += 1;
		closeTo(shared);
		for (const mark of child.marks.slice(shared)) {
			result += markTags(mark)[0];
			active = [...active, mark];
		}
		if (child.isText) {
			let text = (child.text ?? "").replace(/[\t\n\r\f]/g, " ").replace(/ {2}/g, " \u00a0");
			if (index === 0 || parent.child(index - 1).type === nodes.hard_break) text = text.replace(/^ /, "\u00a0");
			result += escapeText(text);
		} else if (child.type === nodes.hard_break) result += "<br>";
		else if (child.type === nodes.image) result += open("img", { src: child.attrs.src, alt: child.attrs.alt }, child.attrs.extra);
	});
	closeTo(0);
	return result;
}

/** Text straight in its list item or cell, with no `<p>` of its own. */
function isBare(node: Node, index: number, parent: Node): boolean {
	if (index > 0 || node.type !== nodes.paragraph || node.attrs.extra) return false;
	return node.attrs.bare === true || (node.attrs.bare === null && parent.type !== nodes.blockquote);
}

export const childrenOf = (node: Node): Node[] => Array.from({ length: node.childCount }, (_, i) => node.child(i));

type Write = (node: Node, line: string) => string;

/** A node's source: the file's own while nobody changed it, its children's own where only some did. */
const nodeSource: Write = (node, line) => {
	const known = sources.get(node);
	if (known !== undefined) return known;
	const made = buildSource(node, line, nodeSource);
	sources.set(node, made);
	return made;
};

const SPACE_BEFORE = /[ \t\n\r\f]*$/;

/**
 * Writes the change from `old` to `node` into the source `old` has, so all
 * around it in the same list or table stays as the file has it. Null when only
 * building the node again will do.
 */
function patchSource(old: Node, node: Node, line: string): string | null {
	const known = sources.get(old);
	if (known === undefined || old.isLeaf || old.inlineContent || !old.sameMarkup(node)) return null;
	if (old.type === nodes.table && /<tr/i.test(old.attrs.lead as string)) return null;
	const before = childrenOf(old);
	const after = childrenOf(node);
	adoptSources(after, before);
	const opening = [...sourceTags(known)][0];
	if (!opening) return null;
	const spans: ({ start: number; end: number; space: string } | null)[] = [];
	let at = opening.end;
	for (const [i, child] of before.entries()) {
		const source = isBare(child, i, old) ? undefined : sources.get(child);
		if (source === undefined) {
			spans.push(null);
			continue;
		}
		const start = known.indexOf(source, at);
		if (start < 0) return null;
		spans.push({ start, end: start + source.length, space: SPACE_BEFORE.exec(known.slice(at, start))![0] });
		at = start + source.length;
	}
	const lineOf = (space: string) => (space.includes("\n") ? space.slice(space.lastIndexOf("\n")) : line + CHILD_INDENT);
	const resizable = old.type === nodes.table || old.type === nodes.table_row || old.type === nodes.bullet_list || old.type === nodes.ordered_list || old.type === nodes.check_list;
	const sectionOf = (index: number) => before[index]!.attrs.section as string | null;
	let result = "";
	let from = 0;
	for (const hunk of pairedHunks(before, after)) {
		const added = after.slice(hunk.start, hunk.end);
		const removed = spans.slice(hunk.from, hunk.to);
		if (removed.length === 1 && added.length === 1) {
			const span = removed[0];
			const child = added[0]!;
			if (!span || isBare(child, hunk.start, node)) return null;
			if (old.type === nodes.table && child.attrs.section !== sectionOf(hunk.from) && (child.attrs.section !== null || sectionOf(hunk.from) === "thead")) return null;
			const childLine = lineOf(span.space);
			result += known.slice(from, span.start) + (patchSource(before[hunk.from]!, child, childLine) ?? nodeSource(child, childLine));
			from = span.end;
			continue;
		}
		if (!resizable) return null;
		if (removed.length) {
			for (const span of removed) {
				if (!span) return null;
				result += known.slice(from, span.start).replace(SPACE_BEFORE, "");
				from = span.end;
			}
			continue;
		}
		// A new row goes beside the one before it, but never into the head.
		const first = hunk.from === 0 || (old.type === nodes.table && sectionOf(hunk.from - 1) === "thead");
		const beside = first ? hunk.from : hunk.from - 1;
		const place = spans[beside];
		if (!place) return null;
		if (old.type === nodes.table) {
			const section = sectionOf(beside);
			if (section === "thead" || added.some((row) => row.attrs.section !== null && row.attrs.section !== section)) return null;
		}
		const written = added.map((child) => nodeSource(child, lineOf(place.space)));
		const cutAt = first ? place.start : place.end;
		result += known.slice(from, cutAt) + written.map((source) => (first ? source + place.space : place.space + source)).join("");
		from = cutAt;
	}
	const patched = result + known.slice(from);
	sources.set(node, patched);
	return patched;
}

function buildSource(node: Node, line: string, write: Write): string {
	const { attrs, type } = node;
	const inner = line + CHILD_INDENT;
	const children = (parent: Node, at: string) => {
		const found: string[] = [];
		parent.forEach((child) => { found.push(at + write(child, at)); });
		return found.join("");
	};
	const body = (at: string): string => {
		if (node.childCount === 1 && !isBare(node.child(0), 0, node) && node.child(0).type === nodes.paragraph) return write(node.child(0), at);
		let result = "";
		let broken = false;
		node.forEach((child, _offset, index) => {
			if (isBare(child, index, node)) result += inlineSource(child);
			else {
				result += at + write(child, at);
				broken = true;
			}
		});
		return broken ? result + line : result;
	};
	switch (type) {
		case nodes.paragraph:
			return `${open("p", attrs.extra)}${inlineSource(node)}</p>`;
		case nodes.heading:
			return `${open(`h${attrs.level}`, attrs.extra)}${inlineSource(node)}</h${attrs.level}>`;
		case nodes.horizontal_rule:
			return open("hr", attrs.extra);
		case nodes.kept:
			return attrs.html as string;
		case nodes.code_block: {
			const text = escapeText(node.textContent);
			// The parser drops a line break straight after <pre>.
			if (!attrs.coded) return `${open("pre", attrs.extra)}${text.startsWith("\n") ? "\n" : ""}${text}</pre>`;
			return `${open("pre", attrs.extra)}${open("code", attrs.codeExtra)}${text}</code></pre>`;
		}
		case nodes.figure: {
			const image = open("img", { src: attrs.src, alt: attrs.alt }, attrs.imageExtra);
			if (attrs.bare && !node.childCount) return image;
			const caption = node.childCount || attrs.captionExtra ? `${inner}${open("figcaption", attrs.captionExtra)}${inlineSource(node)}</figcaption>` : "";
			return `${open("figure", attrs.extra)}${inner}${image}${caption}${line}</figure>`;
		}
		case nodes.blockquote:
			return `${open("blockquote", attrs.extra)}${body(inner)}</blockquote>`;
		case nodes.bullet_list:
		case nodes.check_list:
			return `${open("ul", attrs.extra)}${children(node, inner)}${line}</ul>`;
		case nodes.ordered_list:
			return `${open("ol", attrs.start === 1 ? null : { start: String(attrs.start) }, attrs.extra)}${children(node, inner)}${line}</ol>`;
		case nodes.list_item:
			return `${open("li", attrs.extra)}${body(inner)}</li>`;
		case nodes.check_item:
			return `${open("li", attrs.extra)}<input type="checkbox"${attrs.checked ? " checked" : ""} disabled> ${body(inner)}</li>`;
		case nodes.table_row:
			return `${open("tr", attrs.extra)}${children(node, inner)}${line}</tr>`;
		case nodes.table_cell:
		case nodes.table_header: {
			const tag = type === nodes.table_header ? "th" : "td";
			const span = (value: number) => (value === 1 ? null : String(value));
			return `${open(tag, { colspan: span(attrs.colspan), rowspan: span(attrs.rowspan) }, attrs.extra)}${body(inner)}</${tag}>`;
		}
		case nodes.table:
			return `${open("table", attrs.extra)}${attrs.lead ? inner + (attrs.lead as string) : ""}${rowsSource(node, inner, write)}${line}</table>`;
		default:
			throw new RangeError(`No source for ${type.name}`);
	}
}

/** The rows in the sections the file has them in. A row added by hand joins the one it was put beside, but never the head. */
function rowsSource(table: Node, line: string, write: Write): string {
	const rows: { node: Node; section: string | null }[] = [];
	table.forEach((node) => { rows.push({ node, section: node.attrs.section as string | null }); });
	if (rows.every(({ section }) => section === null)) return rows.map(({ node }) => line + write(node, line)).join("");
	const after = (from: number) => rows.slice(from).find(({ section }) => section !== null && section !== "thead")?.section ?? "tbody";
	rows.forEach((row, i) => {
		if (row.section !== null) return;
		const before = rows[i - 1]?.section;
		if (i === 0) row.section = rows.find(({ section }) => section !== null)!.section;
		else row.section = before && before !== "thead" ? before : after(i);
	});
	let result = "";
	let current: string | null = null;
	for (const { node, section } of rows) {
		if (section !== current) {
			if (current) result += `${line}</${current}>`;
			result += `${line}<${section}>`;
			current = section;
		}
		result += line + CHILD_INDENT + write(node, line + CHILD_INDENT);
	}
	return `${result}${line}</${current}>`;
}

/** Gives nodes the same as one of `known` that one's source: an undone change makes a new node like the old. */
export function adoptSources(made: readonly Node[], known: readonly Node[]): void {
	for (const node of made) {
		if (sources.has(node)) continue;
		const same = known.find((each) => each.eq(node));
		const source = same && sources.get(same);
		if (source !== undefined) sources.set(node, source);
	}
}

const keys = new WeakMap<Node, string>();
const keySource: Write = (node, line) => sources.get(node) ?? buildSource(node, line, keySource);

/** The source two nodes are compared by. It is not what goes in the file: where the node is there is not known yet. */
export function nodeKey(node: Node): string {
	const known = sources.get(node) ?? keys.get(node);
	if (known !== undefined) return known;
	const made = keySource(node, "\n");
	keys.set(node, made);
	return made;
}

/** Where a run of `a` was replaced by a run of `b`: `a[from, to)` by `b[start, end)`. */
export type Hunk = { from: number; to: number; start: number; end: number };

const MAX_COMPARED = 4_000_000;

/** What changed between two lists. A run replaced by as many others is taken one by one. */
export function diffLists(a: readonly string[], b: readonly string[]): Hunk[] {
	let head = 0;
	while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
	let tail = 0;
	while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
	const rows = a.length - head - tail;
	const columns = b.length - head - tail;
	const hunks: Hunk[] = [];
	const add = (hunk: Hunk) => {
		const count = hunk.to - hunk.from;
		if (count > 1 && count === hunk.end - hunk.start) {
			for (let i = 0; i < count; i += 1) hunks.push({ from: hunk.from + i, to: hunk.from + i + 1, start: hunk.start + i, end: hunk.start + i + 1 });
		} else if (count || hunk.end > hunk.start) hunks.push(hunk);
	};
	if (!rows || !columns || rows * columns > MAX_COMPARED) {
		add({ from: head, to: head + rows, start: head, end: head + columns });
		return hunks;
	}
	const width = columns + 1;
	const common = new Uint32Array((rows + 1) * width);
	for (let i = rows - 1; i >= 0; i -= 1) {
		for (let j = columns - 1; j >= 0; j -= 1) {
			common[i * width + j] = a[head + i] === b[head + j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
		}
	}
	let i = 0;
	let j = 0;
	let from = 0;
	let start = 0;
	while (i < rows && j < columns) {
		if (a[head + i] === b[head + j]) {
			add({ from: head + from, to: head + i, start: head + start, end: head + j });
			i += 1;
			j += 1;
			from = i;
			start = j;
		} else if (common[(i + 1) * width + j]! >= common[i * width + j + 1]!) i += 1;
		else j += 1;
	}
	add({ from: head + from, to: head + rows, start: head + start, end: head + columns });
	return hunks;
}

/** What changed between two lists of nodes, each hunk one node for one, only added or only taken out. */
function pairedHunks(a: readonly Node[], b: readonly Node[]): Hunk[] {
	return diffLists(a.map(nodeKey), b.map(nodeKey)).flatMap((hunk) => {
		const pairs = Math.min(hunk.to - hunk.from, hunk.end - hunk.start);
		const paired = Array.from({ length: pairs }, (_, i): Hunk => ({ from: hunk.from + i, to: hunk.from + i + 1, start: hunk.start + i, end: hunk.start + i + 1 }));
		const rest = { ...hunk, from: hunk.from + pairs, start: hunk.start + pairs };
		return rest.to > rest.from || rest.end > rest.start ? [...paired, rest] : paired;
	});
}

/** The space the file puts between its blocks. */
function gapBetween(gaps: readonly string[]): string {
	const spaces = gaps.slice(0, -1).filter((gap) => gap.includes("\n") && !gap.trim());
	return spaces[1] ?? spaces[0] ?? "\n";
}

/**
 * The file with its blocks now `current`, every block nobody changed and all
 * that is around them kept to the character. Null when the page would not have
 * them where the source does.
 */
export function writeDoc(file: DocFile, current: readonly Node[]): DocFile | null {
	adoptSources(current, file.nodes);
	const between = gapBetween(file.gaps);
	const line = `\n${/[ \t]*$/.exec(between)![0]}`;
	const was = new Map<number, number>();
	let next = 0;
	let shift = 0;
	const keepUntil = (from: number) => {
		for (; next < from; next += 1) was.set(next + shift, next);
	};
	for (const hunk of pairedHunks(file.nodes, current)) {
		keepUntil(hunk.from);
		if (hunk.to > hunk.from && hunk.end > hunk.start) {
			was.set(hunk.start, hunk.from);
			patchSource(file.nodes[hunk.from]!, current[hunk.start]!, line);
		}
		next = hunk.to;
		shift = hunk.end - hunk.to;
	}
	keepUntil(file.blocks.length);
	const blocks = current.map((node) => nodeSource(node, line));

	const gaps: string[] = [];
	let from = 0;
	// Comments and scripts before a block that is gone stay in the file.
	const left = (to: number) => {
		let kept = "";
		for (; from < to; from += 1) if (file.gaps[from]!.trim()) kept += file.gaps[from]!.trimEnd();
		return kept;
	};
	blocks.forEach((_block, i) => {
		const at = was.get(i);
		if (at === undefined) {
			gaps.push(i === 0 && file.blocks.length && !file.gaps[0]!.trim() ? file.gaps[0]! : between);
			return;
		}
		gaps.push(left(at) + file.gaps[at]!);
		from = at + 1;
	});
	gaps.push(left(file.blocks.length) + file.gaps[file.blocks.length]!);

	const source = file.head + blocks.map((block, i) => gaps[i]! + block).join("") + gaps.at(-1)! + file.tail;
	const again = readDoc(source);
	if (!again || again.blocks.length !== blocks.length || again.blocks.some((block, i) => block !== blocks[i])) return null;
	return { ...again, nodes: [...current] };
}
