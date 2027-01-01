import type { AlignType, List, ListItem, Nodes, PhrasingContent, RootContent, Table, TableCell } from "mdast";
import { Fragment, Mark, type Attrs, type Node } from "prosemirror-model";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { calloutOf, docSchema, isListNode } from "./doc-schema";
import { stripMarkdownFrontmatter } from "./markdown-frontmatter";
import { remarkMath } from "./remark-math";

/** Where a text has each of its characters in the file, and the marks around it there from the outside in. */
export type InlinePlace = { start: number; end: number; from: number[]; to: number[]; marks: (readonly Mark[])[] };

/**
 * Where the file has a node. `prefix` is what its lines after the first start
 * with there, `text` its lines without that, or null when they have less.
 * A list item has its `marker` with the spaces after it, and the `inner` prefix
 * of what is in it, as a quote has.
 */
export type Place = { start: number; end: number; prefix: string; text: string | null; inline?: InlinePlace; inner?: string; marker?: string };

export type Span = { start: number; end: number };

/**
 * A Markdown file and the blocks the editor shows for it. `unseen` are the link
 * addresses and footnotes between them, and `notes` their text, which other
 * parts of the file mean nothing without; `addresses` is that of the links.
 */
export type DocFile = { source: string; nodes: Node[]; keys: string[]; unseen: Span[]; notes: string; addresses: string; footnotes: { label: string; markdown: string }[] };

const { marks, nodes } = docSchema;
const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath);
const places = new WeakMap<Node, Place>();

export const placeOf = (node: Node): Place | undefined => places.get(node);
export const childrenOf = (node: Node): Node[] => Array.from({ length: node.childCount }, (_, i) => node.child(i));

/** Thrown for anything the editor would lose, so the whole block stays as it is in the file. */
class Unknown extends Error {}

const ESCAPED = /[!"#$%&'()*+,\-./:;<=>?@[\]\\^_`{|}~]/;
const ENTITY = /&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z][\da-z]*);/iy;
const LINE_END = /[ \t]*(?:\r\n|\r|\n)/y;
const ALERT = /^>[ \t]*(\[!(?:note|tip|important|warning|caution)\])[ \t]*(\r\n|\r|\n|$)/i;
/** Drawn as pictures, not as code. */
const DRAWN_CODE = /^(?:mermaid|math)$/i;

function matchAt(pattern: RegExp, source: string, at: number): string | null {
	pattern.lastIndex = at;
	return pattern.exec(source)?.[0] ?? null;
}

function decoded(entity: string): string {
	const holder = document.createElement("textarea");
	holder.innerHTML = entity;
	return holder.value;
}

/** The parser finds some addresses only afterwards and leaves out where they are. */
function placeAll(line: readonly PhrasingContent[], source: string, from: number): void {
	let at = from;
	for (const node of line) {
		if (!node.position) {
			const text = "value" in node ? node.value : toText(node);
			const start = Math.max(at, source.indexOf(text, at));
			const place = (offset: number) => ({ line: 1, column: offset + 1, offset });
			node.position = { start: place(start), end: place(start + text.length) };
		}
		if ("children" in node) placeAll(node.children, source, node.position.start.offset!);
		at = node.position.end.offset!;
	}
}

const toText = (node: Nodes): string => ("value" in node ? node.value : "children" in node ? node.children.map(toText).join("") : "");

/** What a line of text means as Markdown, its first character at offset 2. None when it cannot be told. */
export function readLine(text: string): readonly PhrasingContent[] {
	try {
		// After a word it is no list or heading, whatever it starts with.
		const [line] = parser.parse(`x ${text}`).children;
		if (line?.type !== "paragraph") return [];
		placeAll(line.children, `x ${text}`, 0);
		return line.children;
	} catch {
		return [];
	}
}

/** A block's lines without what its list or quote puts before each, or null when some line has less. */
function dedent(raw: string, prefix: string): string | null {
	const lines = raw.split(/\r\n|\r|\n/);
	for (let i = 1; i < lines.length; i += 1) {
		const line = lines[i]!;
		if (line.startsWith(prefix)) lines[i] = line.slice(prefix.length);
		else if (line.trimEnd() === prefix.trimEnd()) lines[i] = "";
		else return null;
	}
	return lines.join("\n");
}

type Char = { text: string; node?: Node; from: number; to: number; marks: readonly Mark[] };

const inCode = (char: Char) => char.marks.some((mark) => mark.type === marks.code);
const isSpace = (char: Char | undefined) => Boolean(char && !char.node && /[ \t\n\r]/.test(char.text) && !inCode(char));
const isBreak = (char: Char | undefined) => char?.node?.type === nodes.hard_break;

/** Spaces as a page shows them: a run is one, and a line has none at either end. */
function collapse(chars: readonly Char[]): Char[] {
	const kept: Char[] = [];
	const trimEnd = () => { while (isSpace(kept.at(-1))) kept.pop(); };
	for (const char of chars) {
		const last = kept.at(-1);
		if (isBreak(char)) {
			trimEnd();
			kept.push(char);
		} else if (!isSpace(char)) kept.push(char);
		else if (isSpace(last)) last!.to = char.to;
		else if (last && !isBreak(last)) kept.push({ ...char, text: " " });
	}
	trimEnd();
	return kept;
}

function contentOf(chars: readonly Char[]): Node[] {
	const found: Node[] = [];
	let text = "";
	let active: readonly Mark[] = Mark.none;
	const flush = () => {
		if (text) found.push(docSchema.text(text, active));
		text = "";
	};
	for (const char of chars) {
		const set = char.marks.length ? Mark.setFrom(char.marks) : Mark.none;
		if (char.node) {
			flush();
			found.push(char.node.mark(set));
			continue;
		}
		if (!Mark.sameSet(set, active)) flush();
		active = set;
		text += char.text;
	}
	flush();
	return found;
}

/** The document in `source`, or null when its blocks cannot be told apart. */
export function readDoc(source: string): DocFile | null {
	let head = source.length - stripMarkdownFrontmatter(source).length;
	if (source[head] === "\uFEFF") head += 1;
	let tree: ReturnType<typeof parser.parse>;
	try {
		tree = parser.parse(source.slice(head));
	} catch {
		return null;
	}
	const spanOf = (node: Nodes): Span => {
		const start = node.position?.start.offset;
		const end = node.position?.end.offset;
		if (start === undefined || end === undefined) throw new Unknown();
		return { start: head + start, end: head + end };
	};
	const rawOf = (node: Nodes) => {
		const { end, start } = spanOf(node);
		return source.slice(start, end);
	};
	const file: DocFile = { source, nodes: [], keys: [], unseen: [], notes: "", addresses: "", footnotes: [] };
	const targets = new Map<string, { url: string; title: string | null }>();
	const collect = (node: Nodes) => {
		if (node.type === "definition" && !targets.has(node.identifier)) targets.set(node.identifier, { url: node.url, title: node.title ?? null });
		if (node.type === "definition" || node.type === "footnoteDefinition") {
			const line = source.slice(source.lastIndexOf("\n", spanOf(node).start - 1) + 1, spanOf(node).start);
			const markdown = dedent(rawOf(node), line) ?? rawOf(node);
			file.notes += `\n\n${markdown}`;
			if (node.type === "footnoteDefinition") file.footnotes.push({ label: node.identifier, markdown });
			else file.addresses += `\n\n${markdown}`;
		}
		if ("children" in node) node.children.forEach(collect);
	};

	/** Each character of `value` and what the file has for it. */
	const align = (value: string, { start, end }: Span, active: readonly Mark[], prefix: string, literal = false): Char[] => {
		const chars: Char[] = [];
		let at = start;
		const push = (text: string, to: number) => {
			for (const unit of text.split("")) chars.push({ text: unit, from: at, to, marks: active });
			at = to;
		};
		for (let i = 0; i < value.length;) {
			const char = value[i]!;
			if (char === "\n" || char === "\r") {
				const line = matchAt(LINE_END, source, at);
				if (line === null) throw new Unknown();
				const next = at + line.length;
				push(" ", literal ? next + (source.startsWith(prefix, next) ? prefix.length : 0) : next + matchAt(/[ \t>]*/y, source, next)!.length);
				i += value.startsWith("\r\n", i) ? 2 : 1;
				continue;
			}
			if (literal ? char === "|" && source.startsWith("\\|", at) : source[at] === "\\" && source[at + 1] === char && ESCAPED.test(char)) {
				push(char, at + 2);
				i += 1;
				continue;
			}
			const entity = !literal && source[at] === "&" ? matchAt(ENTITY, source, at) : null;
			const meant = entity ? decoded(entity) : "";
			if (entity && meant !== entity && value.startsWith(meant, i)) {
				push(meant, at + entity.length);
				i += meant.length;
				continue;
			}
			if (source[at] !== char) throw new Unknown();
			push(char, at + 1);
			i += 1;
		}
		if (source.slice(at, end).trim()) throw new Unknown();
		return chars;
	};

	const inline = (children: readonly PhrasingContent[], prefix: string): { content: Node[]; place?: InlinePlace } => {
		if (!children.length) return { content: [] };
		const chars: Char[] = [];
		const atom = (from: PhrasingContent, node: Node, active: readonly Mark[]) => {
			const span = spanOf(from);
			chars.push({ text: "", node, from: span.start, to: span.end, marks: active });
		};
		const markdownOf = (node: PhrasingContent) => rawOf(node).replace(/(?:\r\n|\r|\n)[ \t>]*/g, "\n");
		const within = (node: PhrasingContent & { children: PhrasingContent[] }, active: readonly Mark[], make: (open: string, close: string) => Mark) => {
			if (!node.children.length) throw new Unknown();
			const outer = spanOf(node);
			const mark = make(source.slice(outer.start, spanOf(node.children[0]!).start), source.slice(spanOf(node.children.at(-1)!).end, outer.end));
			// The same mark inside itself would come back as one.
			if (active.some((each) => each.type === mark.type)) throw new Unknown();
			visit(node.children, [...active, mark]);
		};
		const plain = (type: string) => (open: string, close: string) => {
			if (open !== close) throw new Unknown();
			return marks[type]!.create({ open });
		};
		const link = (url: string, title: string | null | undefined) => (open: string, close: string) => {
			if (/[\r\n]/.test(open + close)) throw new Unknown();
			return marks.link!.create({ href: url, title: title ?? null, open, close });
		};
		const addressOf = (identifier: string) => {
			const address = targets.get(identifier);
			if (!address) throw new Unknown();
			return address;
		};
		const visit = (from: readonly PhrasingContent[], active: readonly Mark[]) => {
			for (const node of from) {
				if (node.type === "text") chars.push(...align(node.value, spanOf(node), active, prefix));
				else if (node.type === "strong") within(node, active, plain("strong"));
				else if (node.type === "emphasis") within(node, active, plain("em"));
				else if (node.type === "delete") within(node, active, plain("strike"));
				else if (node.type === "link") within(node, active, link(node.url, node.title));
				else if (node.type === "linkReference") {
					const { title, url } = addressOf(node.identifier);
					within(node, active, link(url, title));
				} else if (node.type === "inlineCode") {
					const { end, start } = spanOf(node);
					const fence = matchAt(/`+/y, source, start)!;
					const inner = source.slice(start + fence.length, end - fence.length);
					const open = /^ [^]* $/.test(inner) && inner.trim() ? `${fence} ` : fence;
					if (!node.value) throw new Unknown();
					chars.push(...align(node.value, { start: start + open.length, end: end - open.length }, [...active, marks.code!.create({ open })], prefix, true));
				} else if (node.type === "break") atom(node, nodes.hard_break!.create(), active);
				else if (node.type === "image") atom(node, nodes.image!.create({ src: node.url, alt: node.alt ?? "", title: node.title ?? null, markdown: markdownOf(node) }), active);
				else if (node.type === "imageReference") {
					const { title, url } = addressOf(node.identifier);
					atom(node, nodes.image!.create({ src: url, alt: node.alt ?? "", title, markdown: markdownOf(node) }), active);
				} else if (node.type === "footnoteReference" || node.type === "html" || node.type === "inlineMath") {
					atom(node, nodes.kept_inline!.create({ kind: node.type, markdown: markdownOf(node) }), active);
				} else throw new Unknown();
			}
		};
		visit(children, []);
		const shown = collapse(chars);
		return {
			content: contentOf(shown),
			place: { start: spanOf(children[0]!).start, end: spanOf(children.at(-1)!).end, from: shown.map(({ from }) => from), to: shown.map(({ to }) => to), marks: shown.map((char) => char.marks) },
		};
	};

	/** What a callout has after its first line. */
	const withoutAlert = ([first, ...rest]: readonly RootContent[], alert: string): RootContent[] => {
		const [lead, ...others] = first?.type === "paragraph" ? first.children : [];
		if (first?.type !== "paragraph" || lead?.type !== "text" || !lead.value.startsWith(alert)) throw new Unknown();
		const value = lead.value.slice(alert.length).replace(/^(?:\r\n|\r|\n)/, "");
		if (!value && !others.length) return rest;
		const { end, start } = spanOf(lead);
		const at = start + alert.length + matchAt(LINE_END, source, start + alert.length)!.length;
		const from = at + matchAt(/[ \t>]*/y, source, at)!.length - head;
		const place = { start: { ...lead.position!.start, offset: from }, end: { ...lead.position!.end, offset: end - head } };
		const text = value ? [{ ...lead, value, position: place }] : [];
		return [{ ...first, children: [...text, ...others], position: { start: place.start, end: first.position!.end } }, ...rest];
	};

	const make = (type: string, attrs: Attrs | null, content?: readonly Node[]) => nodes[type]!.createChecked(attrs, content);
	const put = (node: Node, { end, start }: Span, prefix: string, more: Partial<Place> = {}): Node => {
		places.set(node, { start, end, prefix, text: dedent(source.slice(start, end), prefix), ...more });
		return node;
	};

	const list = (from: List, prefix: string): Node => {
		const item = (each: ListItem): Node => {
			const span = spanOf(each);
			const found = /^(?:[-+*]|\d{1,9}[.)])([ \t]*)/.exec(source.slice(span.start, span.end));
			if (!found || found[1]!.includes("\t")) throw new Unknown();
			const [lead, space] = found as unknown as [string, string];
			const beside = each.children[0]?.position?.start.line === each.position?.start.line && space.length > 0 && space.length < 5;
			const marker = beside ? lead : `${lead.trimEnd()} `;
			const inner = prefix + " ".repeat(marker.length);
			const content = each.children.map((child) => part(child, inner));
			return put(make("list_item", { checked: each.checked ?? null }, content.length ? content : [make("paragraph", null)]), span, prefix, { inner, marker });
		};
		const marker = /^(?:\d+)?(.)/.exec(rawOf(from))![1]!;
		const loose = Boolean(from.spread) || from.children.some((each) => each.spread);
		return make(from.ordered ? "ordered_list" : "bullet_list", { loose, marker, ...(from.ordered ? { start: from.start ?? 1 } : {}) }, from.children.map(item));
	};

	const table = (from: Table, prefix: string): Node => {
		const aligns: AlignType[] = from.align ?? [];
		const type = (row: number) => (row ? "table_cell" : "table_header");
		const cell = (each: TableCell, row: number, column: number): Node => {
			const span = spanOf(each);
			const { content, place } = inline(each.children, prefix);
			const line = make("paragraph", null, content);
			if (place) places.set(line, { start: place.start, end: place.end, prefix, text: null, inline: place });
			return put(make(type(row), { align: aligns[column] ?? null }, [line]), span, prefix, { text: place ? source.slice(place.start, place.end) : "" });
		};
		return make("table", null, from.children.map((each, row) => {
			if (each.children.length > aligns.length) throw new Unknown();
			const cells = aligns.map((align, column) => (each.children[column] ? cell(each.children[column], row, column) : make(type(row), { align: align ?? null }, [make("paragraph", null)])));
			return put(make("table_row", null, cells), spanOf(each), prefix);
		}));
	};

	const block = (from: RootContent, prefix: string): Node => {
		const span = spanOf(from);
		if (from.type === "paragraph" || from.type === "heading") {
			const { content, place } = inline(from.children, prefix);
			const node = make(from.type, from.type === "heading" ? { level: from.depth } : null, content);
			// A checkbox before it is its item's.
			return put(node, from.type === "paragraph" && place ? { start: place.start, end: span.end } : span, prefix, place ? { inline: place } : {});
		}
		if (from.type === "thematicBreak") return put(make("horizontal_rule", null), span, prefix);
		if (from.type === "blockquote") {
			const raw = rawOf(from);
			const alert = ALERT.exec(raw);
			// Only a quote by itself is drawn as a callout.
			if (alert && prefix) throw new Unknown();
			const inner = `${prefix}${raw[1] === " " ? "> " : ">"}`;
			const content = (alert ? withoutAlert(from.children, alert[1]!) : from.children).map((child) => part(child, inner));
			return put(make("blockquote", { alert: alert?.[1] ?? null }, content.length ? content : [make("paragraph", null)]), span, prefix, { inner });
		}
		if (from.type === "code") {
			if (DRAWN_CODE.test(from.lang ?? "")) throw new Unknown();
			const text = from.value.replace(/\r\n?/g, "\n");
			return put(make("code_block", { info: [from.lang, from.meta].filter(Boolean).join(" ") }, text ? [docSchema.text(text)] : []), span, prefix);
		}
		if (from.type === "list") return put(list(from, prefix), span, prefix);
		if (from.type === "table") return put(table(from, prefix), span, prefix);
		throw new Unknown();
	};

	/** A block, or the part of the file it is when the editor cannot change it. */
	const part = (from: RootContent, prefix: string): Node => {
		// An address in a list or a quote is nothing to show: all of it stays as it is.
		if (from.type === "definition" || from.type === "footnoteDefinition") throw new Unknown();
		try {
			const node = block(from, prefix);
			// What would not be written the way it was read is not changed here at all.
			if (rawKey(node) !== nodeKey(node)) throw new Unknown();
			return node;
		} catch (error) {
			if (!(error instanceof Unknown) && !(error instanceof RangeError)) throw error;
			if (prefix && holdsNotes(from)) throw new Unknown();
			const markdown = dedent(rawOf(from), prefix);
			if (markdown === null) throw new Unknown();
			return put(make("kept", { markdown }), spanOf(from), prefix);
		}
	};

	try {
		collect(tree);
		for (const child of tree.children) {
			if (child.type === "definition" || child.type === "footnoteDefinition") {
				file.unseen.push(spanOf(child));
				continue;
			}
			let node = part(child, "");
			const last = file.nodes.at(-1);
			if (last && joins(last, node)) node = put(make("kept", { markdown: dedent(rawOf(child), "")! }), spanOf(child), "");
			file.nodes.push(node);
		}
	} catch (error) {
		if (error instanceof Unknown || error instanceof RangeError) return null;
		throw error;
	}
	file.keys = file.nodes.map(rawKey);
	return file;
}

function holdsNotes(node: Nodes): boolean {
	return node.type === "definition" || node.type === "footnoteDefinition" || ("children" in node && node.children.some(holdsNotes));
}

/** Whether two lists side by side are one in a file. */
export function joins(a: Node, b: Node): boolean {
	return isListNode(a) && a.type === b.type && (a.attrs.marker === b.attrs.marker || a.attrs.marker === null || b.attrs.marker === null);
}

const DELIMITED = [marks.strong!, marks.em!, marks.strike!];
const has = (char: Char | undefined, type: Mark["type"]) => Boolean(char?.marks.some((mark) => mark.type === type));

const PUNCTUATION = /[\p{P}\p{S}]/u;
const isBlank = (char: Char) => isBreak(char) || (!char.node && /\s/.test(char.text));
/** A character that is no space and no punctuation, which a marker beside it is read by. */
export const isWordChar = (text: string) => !/\s/.test(text) && !PUNCTUATION.test(text);

/**
 * Where bold, italic or struck words start or end with punctuation and touch a
 * letter outside, no marker is read as one. The marks to take off the
 * punctuation there, as a person writes `file(**s**)`; not when nothing else has it.
 */
function strayMarks(chars: readonly Char[]): { at: number; type: Mark["type"] }[] {
	const found: { at: number; type: Mark["type"] }[] = [];
	const loose = (char: Char) => isBlank(char) || (!char.node && PUNCTUATION.test(char.text) && !char.marks.some((mark) => mark.type === marks.link || mark.type === marks.code));
	// Where a mark of the letter ends in between, its own marker is what stands there.
	const touches = (outer: Char | undefined, inner: Char) => Boolean(outer && !outer.node && isWordChar(outer.text) && !isBlank(inner) && loose(inner)
		&& outer.marks.every((mark) => inner.marks.some((each) => each.type === mark.type && each.attrs.href === mark.attrs.href)));
	for (const type of DELIMITED) {
		for (let start = 0; start < chars.length; start += 1) {
			if (!has(chars[start], type)) continue;
			let end = start;
			while (has(chars[end], type)) end += 1;
			if (touches(chars[start - 1], chars[start]!) || touches(chars[end], chars[end - 1]!)) {
				let from = start;
				let to = end;
				while (from < to && loose(chars[from]!)) from += 1;
				while (to > from && loose(chars[to - 1]!)) to -= 1;
				if (from < to) for (let at = start; at < end; at += 1) if (at < from || at >= to) found.push({ at, type });
			}
			start = end;
		}
	}
	return found;
}

function charsOf(node: Node): Char[] {
	const chars: Char[] = [];
	node.forEach((child) => {
		if (child.isText) for (const text of child.text!.split("")) chars.push({ text, from: 0, to: 0, marks: child.marks });
		else chars.push({ text: "", node: child, from: 0, to: 0, marks: child.marks });
	});
	return chars;
}

/** The marks in a document that its file has beside the character they are on, from the start of the document. */
export function misplacedMarks(doc: Node): { at: number; type: Mark["type"]; line: Node }[] {
	const found: { at: number; type: Mark["type"]; line: Node }[] = [];
	doc.descendants((line, pos) => {
		if (!line.inlineContent) return true;
		if (!line.type.spec.code) for (const { at, type } of strayMarks(charsOf(line))) found.push({ at: pos + 1 + at, type, line });
		return false;
	});
	return found;
}

/** A line's content as a file can hold it: spaces as a page shows them, and none at the edge of bold, italic or struck words. */
function cleanContent(node: Node, breaks: boolean): Fragment {
	let clean = collapse(charsOf(node).map((char) => (isBreak(char) && !breaks ? { ...char, text: " ", node: undefined } : char)));
	while (isBreak(clean[0])) clean = collapse(clean.slice(1));
	while (isBreak(clean.at(-1))) clean = collapse(clean.slice(0, -1));
	const drop = (at: number, type: Mark["type"]) => { clean[at] = { ...clean[at]!, marks: clean[at]!.marks.filter((mark) => mark.type !== type) }; };
	for (const type of DELIMITED) {
		for (let i = 0; i < clean.length; i += 1) if (has(clean[i], type) && !has(clean[i - 1], type) && isBlank(clean[i]!)) drop(i, type);
		for (let i = clean.length - 1; i >= 0; i -= 1) if (has(clean[i], type) && !has(clean[i + 1], type) && isBlank(clean[i]!)) drop(i, type);
	}
	for (const { at, type } of strayMarks(clean)) drop(at, type);
	const content = Fragment.from(contentOf(clean));
	return content.eq(node.content) ? node.content : content;
}

const canonicals = new WeakMap<Node, Node>();
const isEmptyLine = (node: Node) => node.type === nodes.paragraph && !node.childCount;

/** Blocks as a file can hold them: with no empty lines, and lists that meet as one. */
export function canonicalBlocks(blocks: readonly Node[]): Node[] {
	const found: Node[] = [];
	for (const each of blocks) {
		const node = canonical(each);
		const last = found.at(-1);
		if (isEmptyLine(node)) continue;
		if (last && joins(last, node)) found[found.length - 1] = last.type.create({ ...last.attrs, marker: last.attrs.marker ?? node.attrs.marker }, last.content.append(node.content));
		else found.push(node);
	}
	return found;
}

/** The node as it would come back from a file: the same one when nothing about it changes. */
function canonical(node: Node): Node {
	const known = canonicals.get(node);
	if (known) return known;
	let made = node;
	if (node.type === nodes.table_cell || node.type === nodes.table_header) {
		const line = node.child(0);
		const content = cleanContent(line, false);
		if (content !== line.content) made = node.copy(Fragment.from(line.copy(content)));
	} else if (node.type === nodes.paragraph || node.type === nodes.heading) {
		const content = cleanContent(node, node.type === nodes.paragraph);
		if (content !== node.content) made = node.copy(content);
	} else if (!node.isLeaf && !node.inlineContent) {
		const before = childrenOf(node);
		const blocks = node.type === nodes.list_item || node.type === nodes.blockquote ? canonicalBlocks(before) : before.map(canonical);
		if (!blocks.length) blocks.push(nodes.paragraph!.create());
		// A checkbox is one only before some text.
		const checked = node.type === nodes.list_item && (blocks[0]!.type !== nodes.paragraph || !blocks[0]!.childCount) ? { checked: null } : node.attrs;
		if (blocks.length !== before.length || blocks.some((block, i) => block !== before[i]) || (node.attrs.checked ?? null) !== (checked.checked ?? null)) made = node.type.create(checked, blocks);
	}
	canonicals.set(node, made);
	if (made !== node) canonicals.set(made, made);
	return made;
}

const keys = new WeakMap<Node, string>();

/** What a node says, without how a file writes it: `**a**` and `__a__` are the same. */
export function rawKey(node: Node): string {
	const known = keys.get(node);
	if (known !== undefined) return known;
	const { attrs, type } = node;
	const said = type === nodes.heading ? attrs.level : type === nodes.code_block ? attrs.info : type === nodes.ordered_list ? attrs.start
		: type === nodes.list_item ? attrs.checked : type === nodes.kept ? attrs.markdown : type === nodes.blockquote ? calloutOf(node) : attrs.align ?? null;
	const inside = node.inlineContent && !type.spec.code ? inlineKeys(node) : node.isTextblock ? [node.textContent] : childrenOf(node).map(rawKey);
	const key = JSON.stringify([type.name, said, inside]);
	keys.set(node, key);
	return key;
}

function inlineKeys(node: Node): unknown[] {
	const found: [string, unknown][] = [];
	node.forEach((child) => {
		// An address is a link by itself wherever it is written.
		const around = JSON.stringify(child.marks.filter((mark) => mark.attrs.open !== "").map((mark) => [mark.type.name, mark.attrs.href, mark.attrs.title]));
		const last = found.at(-1);
		if (!child.isText) found.push([around, child.type === nodes.image ? [child.attrs.src, child.attrs.alt, child.attrs.title] : [child.type.name, child.attrs.markdown]]);
		else if (last?.[0] === around && typeof last[1] === "string") last[1] += child.text!;
		else found.push([around, child.text!]);
	});
	return found;
}

/** What two nodes are compared by: what a file would have for them. */
export const nodeKey = (node: Node): string => rawKey(canonical(node));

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

/** What changed between two lists, each hunk one node for one, only added or only taken out. */
export function pairedHunks(a: readonly string[], b: readonly string[]): Hunk[] {
	return diffLists(a, b).flatMap((hunk) => {
		const pairs = Math.min(hunk.to - hunk.from, hunk.end - hunk.start);
		const paired = Array.from({ length: pairs }, (_, i): Hunk => ({ from: hunk.from + i, to: hunk.from + i + 1, start: hunk.start + i, end: hunk.start + i + 1 }));
		const rest = { ...hunk, from: hunk.from + pairs, start: hunk.start + pairs };
		return rest.to > rest.from || rest.end > rest.start ? [...paired, rest] : paired;
	});
}
