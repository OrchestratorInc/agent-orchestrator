import { Fragment, type Mark, type Node } from "prosemirror-model";
import { canonicalBlocks, childrenOf, isWordChar, pairedHunks, placeOf, rawKey, readDoc, type DocFile, type Span } from "./doc-file";
import { docSchema, isListNode } from "./doc-schema";

/** One change to the source. `exact`: text the file had before, with its own line ends. */
type Edit = Span & { text: string; exact?: boolean };

/**
 * How a change is written. `whole`: a changed line anew rather than only its
 * changed words. `plain`: without the file's own way of marking bold or links.
 * `reuse`: the file whose words a line split, joined or moved keeps as written.
 * `references`: a letter that keeps a marker beside it from being one as `&#101;`.
 * `escape`: the characters taken as they are, `^` for what a line starts with.
 */
type Style = { whole: boolean; plain: boolean; reuse: DocFile | null; references?: boolean; escape: string; bullet: string };

const { marks, nodes } = docSchema;

/** Thrown where a change cannot be put into what the file has, so more of it is written anew. */
class Cannot extends Error {}

const SPECIAL = ["\\", "`", "*", "_", "[", "<", "&", "~", "$", "!", "#", "|"];

function escapeText(text: string, escape: string, lineStart: boolean): string {
	const written = Array.from(text, (char) => ((char === "]" || SPECIAL.includes(char)) && escape.includes(char) ? `\\${char}` : char)).join("");
	if (!lineStart || !escape.includes("^")) return written;
	return written.replace(/^(\d{1,9})(?=[.)])/, "$1\\").replace(/^(?=[-+>=:#|~*])/, "\\");
}

/** Every way to write a node, the cleanest first. A character there were as many of in `old` is no news to try alone, and `]` is escaped only when nothing else will do. */
function* stylesFor(node: Node, bullet: string, file: DocFile, old?: Node): Generator<Style> {
	const text = node.textContent;
	const before = old?.textContent ?? "";
	const present = SPECIAL.filter((char) => text.includes(char));
	const added = present.filter((char) => text.split(char).length > before.split(char).length);
	const all = `^${present.join("")}`;
	const closing = text.includes("]") ? ["]", `${all}]`] : [];
	for (const escapes of [[...new Set(["", "^", ...added, all])], closing]) {
		for (const references of [false, true]) {
			for (const [reuse, whole, plain] of [[file, false, false], [null, false, false], [null, true, false], [null, true, true]] as const) {
				if (!references || !reuse) for (const escape of escapes) yield { whole, plain, reuse, references, escape, bullet };
			}
		}
	}
}

const sameMark = (a: Mark, b: Mark) => a.type === b.type && (a.type !== marks.link || (a.attrs.href === b.attrs.href && a.attrs.title === b.attrs.title));

const DELIMITED = [marks.strong!, marks.em!, marks.strike!];

/** Whether the marker between a letter and what is marked beside it is read as one only when the letter is a reference. `marked` is that text from the marker on. */
function blocksMarker(letter: Node | undefined, inner: Node | undefined, marked: string): boolean {
	if (!letter?.isText || !inner || letter.marks.some((mark) => mark.type === marks.code)) return false;
	const opened = inner.marks.filter((mark) => !letter.marks.some((each) => sameMark(each, mark)));
	const closes = letter.marks.some((mark) => !inner.marks.some((each) => sameMark(each, mark)));
	const delimiters = opened.filter((mark) => DELIMITED.includes(mark.type)).length;
	return delimiters > 0 && !closes && (opened.length > 1 || !inner.isText || !isWordChar(marked));
}

const asReference = (char: string) => (char.length > 1 || isWordChar(char) ? `&#${char.codePointAt(0)};` : char);

/** How much two lines say the same from their start, or from their end, however bold and links are written there. */
function shared(a: Fragment, b: Fragment, fromEnd = false): number {
	const childOf = (content: Fragment, index: number) => content.maybeChild(fromEnd ? content.childCount - 1 - index : index);
	const at = { a: 0, b: 0 };
	const inside = { a: 0, b: 0 };
	let size = 0;
	for (;;) {
		const one = childOf(a, at.a);
		const other = childOf(b, at.b);
		if (!one || !other || one.type !== other.type || one.marks.length !== other.marks.length || !one.marks.every((mark) => other.marks.some((each) => sameMark(mark, each)))) return size;
		if (one.isText) {
			const texts = { a: one.text!, b: other.text! };
			const count = Math.min(texts.a.length - inside.a, texts.b.length - inside.b);
			for (let i = 0; i < count; i += 1) {
				const x = fromEnd ? texts.a.length - 1 - inside.a - i : inside.a + i;
				const y = fromEnd ? texts.b.length - 1 - inside.b - i : inside.b + i;
				if (texts.a[x] !== texts.b[y]) return size + i;
			}
			size += count;
			for (const side of ["a", "b"] as const) {
				inside[side] += count;
				if (inside[side] < texts[side].length) continue;
				at[side] += 1;
				inside[side] = 0;
			}
			continue;
		}
		if (!one.hasMarkup(other.type, other.attrs, one.marks)) return size;
		size += one.nodeSize;
		at.a += 1;
		at.b += 1;
	}
}

const reversed = (text: string) => text.split("").reverse().join("");

function address(href: string, title: string | null): string {
	const safe = /^[^\s<>()\\]+$/.test(href) ? href : `<${href.replace(/[<>\\]/g, "\\$&").replace(/[\r\n]/g, "")}>`;
	return `(${safe}${title === null ? "" : ` "${title.replace(/["\\]/g, "\\$&")}"`})`;
}

function codeFence(text: string): string {
	const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), ([run]) => run.length));
	return `${"`".repeat(longest + 1)}${/^`|`$|^ [^]* $/.test(text) ? " " : ""}`;
}

export function imageMarkdown({ attrs, marks: around }: Node, linked = false): string {
	const link = linked ? around.find((mark) => mark.type === marks.link) : undefined;
	const image = `![${escapeText(attrs.alt, "\\`*_[]<&~$", false)}]${address(attrs.src, attrs.title)}`;
	return link ? `[${image}]${address(link.attrs.href, null)}` : image;
}

type LineContext = { style: Style; prefix: string; cell?: boolean; lineStart?: boolean };

/**
 * The source of `content`, going on from inside the marks `before` to inside the
 * marks `after`, both from the outside in.
 */
function inlineText(content: Fragment, before: readonly Mark[], after: readonly Mark[], { cell, lineStart, prefix, style }: LineContext): string {
	const children: Node[] = [];
	content.forEach((child) => { children.push(child); });
	const own = (mark: Mark): string | null => (style.plain ? null : mark.attrs.open as string | null);
	const closeOf = (mark: Mark) => (mark.type === marks.link ? (style.plain ? null : mark.attrs.close as string | null) ?? `]${address(mark.attrs.href, mark.attrs.title)}` : null);
	let active = before.map((mark) => ({ mark, close: closeOf(mark) ?? reversed(mark.attrs.open ?? "") }));
	let out = "";
	const reach = (mark: Mark, from: number) => {
		let to = from;
		while (to < children.length && children[to]!.marks.some((each) => sameMark(each, mark))) to += 1;
		return to === children.length && after.some((each) => sameMark(each, mark)) ? to + 1 : to;
	};
	const goInto = (marksNow: readonly Mark[], at: number) => {
		let shared = active.findIndex(({ mark }) => !marksNow.some((each) => sameMark(each, mark)));
		if (shared < 0) shared = active.length;
		// No other marker can stand inside code.
		const code = active.findIndex(({ mark }) => mark.type === marks.code);
		if (code >= 0 && marksNow.length > active.length) shared = Math.min(shared, code);
		for (const { close } of active.slice(shared).reverse()) out += close;
		active = active.slice(0, shared);
		const added = marksNow.filter((mark) => !active.some((each) => sameMark(each.mark, mark)))
			.sort((a, b) => Number(a.type === marks.code) - Number(b.type === marks.code) || reach(b, at) - reach(a, at));
		for (const mark of added) {
			const open = own(mark) ?? (mark.type === marks.link ? "[" : mark.type === marks.strong ? "**" : mark.type === marks.em ? "*" : mark.type === marks.strike ? "~~" : codeFence(children[at]?.text ?? ""));
			out += open;
			active.push({ mark, close: closeOf(mark) ?? reversed(open) });
		}
	};
	const onOwnLine = (markdown: string) => markdown.replaceAll("\n", `\n${prefix}`);
	children.forEach((child, at) => {
		goInto(child.marks, at);
		const { attrs, type } = child;
		if (child.isText) {
			const text = child.text!;
			const first = Boolean(lineStart) && !out.replace(/[*_~]/g, "");
			if (child.marks.some((mark) => mark.type === marks.code)) out += cell ? text.replaceAll("|", "\\|") : text;
			else {
				const letters = Array.from(text);
				const before = children[at - 1];
				const next = children[at + 1];
				const breaksFormula = before?.attrs.kind === "inlineMath" && /^\d/.test(text);
				const lead = style.references && (breaksFormula || blocksMarker(child, before, before?.text?.at(-1) ?? "")) ? asReference(letters.shift()!) : "";
				const tail = style.references && letters.length && blocksMarker(child, next, next?.text?.[0] ?? "") ? asReference(letters.pop()!) : "";
				out += lead + escapeText(letters.join(""), cell ? `${style.escape}|` : style.escape, !lead && (first || before?.type === nodes.hard_break)) + tail;
			}
		} else if (type === nodes.hard_break) out += `\\\n${prefix}`;
		else if (attrs.markdown !== null) out += onOwnLine(attrs.markdown);
		else out += imageMarkdown(child);
	});
	goInto(after, children.length);
	return out;
}

const linesOf = new WeakMap<DocFile, Node[]>();

/** The file's paragraphs and headings, whose words can go on in another line. */
function fileLines(file: DocFile): Node[] {
	const known = linesOf.get(file);
	if (known) return known;
	const found: Node[] = [];
	const visit = (node: Node) => {
		if (node.type === nodes.table) return;
		if (node.inlineContent && placeOf(node)?.inline) found.push(node);
		else node.forEach(visit);
	};
	file.nodes.forEach(visit);
	linesOf.set(file, found);
	return found;
}

/** As `inlineText`, with what `content` starts or ends with taken from the line of the file it came from. */
function lineText(content: Fragment, before: readonly Mark[], after: readonly Mark[], context: LineContext): string {
	const { cell, prefix, style: { reuse } } = context;
	if (!reuse || cell || !content.size) return inlineText(content, before, after, context);
	let head = { line: null as Node | null, size: 0 };
	let tail = { line: null as Node | null, size: 0 };
	for (const line of fileLines(reuse)) {
		const start = shared(line.content, content);
		if (start > head.size) head = { line, size: start };
		const end = shared(line.content, content, true);
		if (end > tail.size) tail = { line, size: end };
	}
	if (head.size >= tail.size) tail.size = Math.min(tail.size, content.size - head.size);
	else head.size = Math.min(head.size, content.size - tail.size);
	const taken = (from: number, to: number) => reuse.source.slice(from, to).replace(/(?:\r\n|\r|\n)[ \t>]*/g, `\n${prefix}`);
	const first = head.size && head.line ? placeOf(head.line)!.inline! : null;
	const last = tail.size && tail.line ? placeOf(tail.line)!.inline! : null;
	const cut = last ? tail.line!.content.size - tail.size : 0;
	const text = [
		first ? inlineText(content.cut(0, 0), before, [], context) + taken(first.start, first.to[head.size - 1]!) : "",
		inlineText(content.cut(head.size, content.size - tail.size), first ? first.marks[head.size - 1]! : before, last ? last.marks[cut]! : after, { ...context, lineStart: context.lineStart && !first }),
		last ? taken(last.from[cut]!, last.end) + inlineText(content.cut(0, 0), [], after, context) : "",
	].join("");
	return context.lineStart ? text.replace(/^[ \t\n]+/, "") : text;
}

const onLines = (text: string, prefix: string) => text.split("\n").map((line, i) => (i === 0 ? line : line ? prefix + line : prefix.trimEnd())).join("\n");

/** What goes between two blocks in a list item, or in anything else when `loose`. */
function between(next: Node, prefix: string, loose: boolean): string {
	const joined = !loose && (next.type === nodes.bullet_list || next.type === nodes.code_block || next.type === nodes.heading || next.type === nodes.blockquote || (next.type === nodes.ordered_list && next.attrs.start === 1));
	return joined ? `\n${prefix}` : `\n${prefix.trimEnd()}\n${prefix}`;
}

const betweenItems = (prefix: string, loose: boolean) => (loose ? `\n${prefix.trimEnd()}\n${prefix}` : `\n${prefix}`);

function join(children: readonly Node[], prefix: string, loose: boolean, style: Style): string {
	return children.map((child, i) => (i ? between(child, prefix, loose) : "") + build(child, prefix, style)).join("");
}

function buildItem(item: Node, marker: string, prefix: string, loose: boolean, style: Style): string {
	const first = item.child(0);
	if (item.childCount === 1 && first.type === nodes.paragraph && !first.childCount) return marker.trimEnd();
	const box = item.attrs.checked === null ? "" : `[${item.attrs.checked ? "x" : " "}] `;
	return marker + box + join(childrenOf(item), prefix + " ".repeat(marker.length), loose, style);
}

function cellText(cell: Node, style: Style): string {
	const known = style.plain ? null : placeOf(cell)?.text;
	return known ?? inlineText(cell.child(0).content, [], [], { cell: true, prefix: "", style });
}

/** A node's source: the file's own for one nobody changed, wherever it is now. */
function build(node: Node, prefix: string, style: Style): string {
	const known = style.plain ? null : placeOf(node)?.text;
	if (known != null) return onLines(known, prefix);
	const { attrs, type } = node;
	const line = () => lineText(node.content, [], [], { lineStart: type === nodes.paragraph, prefix, style });
	switch (type) {
		case nodes.paragraph:
			return line();
		case nodes.heading:
			return `${"#".repeat(attrs.level)} ${line()}`.trimEnd();
		case nodes.horizontal_rule:
			// At the top of a file `---` would start its front matter, and after `-` it is one line of dashes.
			return style.plain ? "***" : "---";
		case nodes.kept:
			return onLines(attrs.markdown, prefix);
		case nodes.code_block: {
			const text = node.textContent;
			const mark = /`/.test(attrs.info) ? "~" : "`";
			const longest = Math.max(2, ...Array.from(text.matchAll(mark === "`" ? /`+/g : /~+/g), ([run]) => run.length));
			const fence = mark.repeat(longest + 1);
			return onLines(`${fence}${attrs.info}\n${text ? `${text}\n` : ""}${fence}`, prefix);
		}
		case nodes.blockquote: {
			const inner = `${prefix}> `;
			const text = join(childrenOf(node), inner, true, style);
			return (attrs.alert === null ? `> ${text}` : `> ${attrs.alert}${text ? `\n${inner}${text}` : ""}`).trimEnd();
		}
		case nodes.bullet_list:
		case nodes.ordered_list:
			return childrenOf(node).map((item, i) => {
				const marker = type === nodes.bullet_list ? `${attrs.marker ?? style.bullet} ` : `${attrs.start + i}${attrs.marker ?? "."} `;
				return buildItem(item, marker, prefix, attrs.loose, style);
			}).join(betweenItems(prefix, attrs.loose));
		case nodes.table:
			return buildTable(node, prefix, style);
		default:
			throw new RangeError(`No source for ${type.name}`);
	}
}

const MAX_PADDED = 40;

function buildTable(table: Node, prefix: string, style: Style): string {
	const rows = childrenOf(table).map((row) => childrenOf(row).map((cell) => cellText(cell, style)));
	const longest = rows[0]!.map((_text, column) => Math.max(3, ...rows.map((row) => row[column]?.length ?? 0)));
	const widths = longest.map((width) => (Math.max(...longest) > MAX_PADDED ? 0 : width));
	const line = (cells: readonly string[]) => `| ${cells.map((text, column) => text.padEnd(widths[column]!)).join(" | ")} |`;
	const rule = childrenOf(table.child(0)).map((cell, column) => {
		const { align } = cell.attrs;
		const start = align === "left" || align === "center" ? ":" : "";
		const end = align === "right" || align === "center" ? ":" : "";
		return start + "-".repeat(Math.max(3, widths[column]!) - start.length - end.length) + end;
	});
	return [line(rows[0]!), line(rule), ...rows.slice(1).map(line)].join(`\n${prefix}`);
}

function applyEdits(source: string, edits: readonly Edit[], eol: string, span: Span = { start: 0, end: source.length }): string {
	const ordered = edits.map((edit, turn) => ({ ...edit, turn })).sort((a, b) => a.start - b.start || a.end - b.end || a.turn - b.turn);
	let result = "";
	let at = span.start;
	for (const { end, exact, start, text } of ordered) {
		if (start < at || end > span.end) throw new Cannot();
		result += source.slice(at, start) + (exact || eol === "\n" ? text : text.replaceAll("\n", eol));
		at = end;
	}
	return result + source.slice(at, span.end);
}

/**
 * The file with its blocks now `current`, as few of its characters changed as
 * can be. `origin` is the file as it was before anything was written here, and
 * `known` what the file had for each block since, so undoing a change brings
 * back exactly that. Null when no way to write it reads back the same.
 */
export function writeDoc(file: DocFile, current: readonly Node[], origin: DocFile, known: ReadonlyMap<string, string>): DocFile | null {
	const wanted = canonicalBlocks(current);
	const keys = wanted.map(rawKey);
	const same = (other: readonly string[]) => other.length === keys.length && other.every((key, i) => key === keys[i]);
	if (same(file.keys)) return file;
	if (same(origin.keys)) return origin;
	const { source } = file;
	const eol = source.includes("\r\n") ? "\r\n" : "\n";
	const bullet = (file.nodes.find((node) => node.type === nodes.bullet_list)?.attrs.marker as string | undefined) ?? "-";
	const things = [...file.unseen, ...file.nodes.map((node) => placeOf(node)!)].sort((a, b) => a.start - b.start);

	const reads = (text: string, node: Node) => {
		const again = readDoc(text + file.notes);
		return again?.nodes.length === 1 && again.keys[0] === rawKey(node);
	};
	const written = new Map<Node, string>();
	const blockText = (node: Node): { text: string; exact?: boolean } => {
		const before = known.get(rawKey(node));
		if (before !== undefined) return { text: before, exact: true };
		const made = written.get(node);
		if (made !== undefined) return { text: made };
		let text = "";
		for (const style of stylesFor(node, bullet, file)) {
			text = build(node, "", style);
			if (reads(text, node)) break;
		}
		written.set(node, text);
		return { text };
	};
	const blockEdits = (old: Node, now: Node): Edit[] => {
		const place = placeOf(old)!;
		const before = known.get(rawKey(now));
		if (before !== undefined) return [{ start: place.start, end: place.end, text: before, exact: true }];
		for (const style of stylesFor(now, bullet, file, old)) {
			try {
				const edits: Edit[] = [];
				change(source, old, now, edits, style);
				if (reads(applyEdits(source, edits, eol, place), now)) return edits;
			} catch (error) {
				if (!(error instanceof Cannot)) throw error;
				break;
			}
		}
		return [{ start: place.start, end: place.end, ...blockText(now) }];
	};

	/** An empty line for blocks on neighbouring lines, which run into each other once one of them changes. */
	const apart = (index: number, at: number): Edit[] => {
		if (!index || index >= file.nodes.length) return [];
		const gap = source.slice(placeOf(file.nodes[index - 1]!)!.end, placeOf(file.nodes[index]!)!.start);
		return /(?:\r\n|\r|\n)[ \t]*(?:\r|\n)/.test(gap) ? [] : [{ start: at, end: at, text: "\n" }];
	};

	for (const [rough, spaced] of [[false, false], [false, true], [true, false], [true, true]]) {
		const edits: Edit[] = [];
		const whole = (node: Node) => {
			const style = { whole: true, plain: true, reuse: null, escape: `^${SPECIAL.join("")}`, bullet };
			return rough ? { text: build(node, "", style) } : blockText(node);
		};
		if (!file.nodes.length) {
			const at = source.trimEnd().length;
			edits.push({ start: at, end: source.length, text: `${at ? "\n\n" : ""}${wanted.map((node) => whole(node).text).join("\n\n")}\n` });
		} else {
			for (const hunk of pairedHunks(file.keys, keys)) {
				if (hunk.to - hunk.from === 1 && hunk.end - hunk.start === 1) {
					const place = placeOf(file.nodes[hunk.from]!)!;
					if (spaced) edits.push(...apart(hunk.from, place.start));
					if (rough) edits.push({ start: place.start, end: place.end, ...whole(wanted[hunk.start]!) });
					else edits.push(...blockEdits(file.nodes[hunk.from]!, wanted[hunk.start]!));
					if (spaced) edits.push(...apart(hunk.to, place.end));
				} else if (hunk.to > hunk.from) {
					edits.push(...removal(file.nodes.slice(hunk.from, hunk.to).map((node) => placeOf(node)!), things));
					const next = file.nodes[hunk.to];
					if (spaced && next) edits.push(...apart(hunk.from, placeOf(next)!.start));
				} else {
					const added = wanted.slice(hunk.start, hunk.end).map(whole);
					const at = hunk.from ? placeOf(file.nodes[hunk.from - 1]!)!.end : placeOf(file.nodes[0]!)!.start;
					for (const each of added) {
						if (hunk.from) edits.push({ start: at, end: at, text: "\n\n" }, { start: at, end: at, ...each });
						else edits.push({ start: at, end: at, ...each }, { start: at, end: at, text: "\n\n" });
					}
					if (spaced) edits.push(...apart(hunk.from, at));
				}
			}
		}
		const again = readDoc(applyEdits(source, edits, eol));
		if (again && same(again.keys)) return again;
	}
	return null;
}

/** A block with a space before each formula that what stands right before it would undo. */
function spaceFormulas(node: Node): Node {
	if (node.isLeaf || node.type.spec.code) return node;
	const children = childrenOf(node);
	return node.copy(Fragment.from(children.flatMap((child, i) => {
		const before = children[i - 1];
		if (child.attrs.kind !== "inlineMath" || !before || !(before.attrs.kind === "inlineMath" || /[\\$]$/.test(before.text ?? ""))) return [spaceFormulas(child)];
		return [docSchema.text(" ", before.marks.filter((mark) => mark.isInSet(child.marks))), child];
	})));
}

/** A block with its words and without the formatting on them, and as plain text when that cannot be written either. */
function wordsOf(node: Node, plain: boolean): Node {
	if (plain) return nodes.paragraph!.create(null, docSchema.text(node.textBetween(0, node.content.size, " ", " ").replace(/[\p{Cc}\s]+/gu, " ").trim() || " "));
	if (node.isText) return node.mark([]);
	return node.isLeaf || node.type.spec.code ? node : node.copy(Fragment.from(childrenOf(node).map((child) => wordsOf(child, false))));
}

/**
 * What could be written of a document. `stands`: what the file has in place of
 * a block it cannot hold as it is, by that block's key. `left`: the keys of
 * blocks that are not in it.
 */
export type WrittenDoc = { file: DocFile; stands: Map<string, Node>; left: Set<string> };

/** As `writeDoc`, with the rest written when some block cannot be. Null when nothing could. */
export function writeWhatFits(file: DocFile, current: readonly Node[], origin: DocFile, known: ReadonlyMap<string, string>): WrittenDoc | null {
	const stands = new Map<string, Node>();
	const left = new Set<string>();
	const all = writeDoc(file, current, origin, known);
	if (all) return { file: all, stands, left };
	const blank = readDoc(file.notes.trimStart());
	const fits = (node: Node) => Boolean(blank && writeDoc(blank, [node], blank, new Map()));
	const blocks = canonicalBlocks(current).map((node) => {
		const key = rawKey(node);
		if (file.keys.includes(key) || known.has(key) || fits(node)) return node;
		const spaced = spaceFormulas(node);
		const stand = canonicalBlocks([spaced]).find(fits) ?? canonicalBlocks([wordsOf(spaced, false)]).find(fits) ?? canonicalBlocks([wordsOf(node, true)]).find(fits);
		if (!stand) return node;
		stands.set(key, stand);
		return stand;
	});
	const words = stands.size ? writeDoc(file, blocks, origin, known) : null;
	if (words) return { file: words, stands, left };
	const hunks = pairedHunks(file.keys, blocks.map(rawKey));
	const taken = new Set<number>();
	let best: DocFile | null = null;
	hunks.forEach((_hunk, turn) => {
		taken.add(turn);
		let at = 0;
		const some = hunks.flatMap((hunk, i) => {
			const same = file.nodes.slice(at, hunk.from);
			at = hunk.to;
			return [...same, ...(taken.has(i) ? blocks.slice(hunk.start, hunk.end) : file.nodes.slice(hunk.from, hunk.to))];
		});
		const next = writeDoc(file, [...some, ...file.nodes.slice(at)], origin, known);
		if (next) best = next;
		else taken.delete(turn);
	});
	hunks.forEach((hunk, turn) => { if (!taken.has(turn)) for (const node of blocks.slice(hunk.start, hunk.end)) left.add(rawKey(node)); });
	return best && { file: best, stands, left };
}

/** Takes out blocks one after another with the lines after them, or before them when nothing follows. */
function removal(gone: readonly Span[], things: readonly Span[]): Edit[] {
	const last = gone.at(-1)!;
	const follows = things.some(({ start }) => start >= last.end);
	return gone.map(({ end, start }) => {
		if (follows) return { start, end: things.find((thing) => thing.start >= end)!.start, text: "" };
		return { start: things.findLast((thing) => thing.end <= start)?.end ?? start, end, text: "" };
	});
}

/** Puts the change from `old` to `now` into the source: around the words that changed, and nothing else. */
function change(source: string, old: Node, now: Node, edits: Edit[], style: Style): void {
	if (rawKey(old) === rawKey(now)) return;
	const place = placeOf(old);
	if (!place) throw new Cannot();
	const found: Edit[] = [];
	try {
		if (old.type !== now.type) throw new Cannot();
		if (old.inlineContent && !old.type.spec.code) {
			if (old.type === nodes.heading && old.attrs.level !== now.attrs.level) {
				const hashes = /^#{1,6}(?=[ \t])/.exec(source.slice(place.start, place.end))?.[0];
				if (!hashes) throw new Cannot();
				found.push({ start: place.start, end: place.start + hashes.length, text: "#".repeat(now.attrs.level) });
			}
			changeLine(source, old, now, found, { style, prefix: place.prefix, lineStart: old.type === nodes.paragraph });
		} else if (old.type === nodes.code_block) changeCode(source, old, now, found);
		else if (old.type === nodes.blockquote && old.attrs.alert !== now.attrs.alert) throw new Cannot();
		else if (old.type === nodes.blockquote) changeChildren(source, childrenOf(old), childrenOf(now), found, style, place.inner!, true);
		else if (isListNode(old)) changeList(source, old, now, found, style);
		else if (old.type === nodes.table) changeTable(source, old, now, found, style);
		else throw new Cannot();
	} catch (error) {
		if (!(error instanceof Cannot)) throw error;
		edits.push({ start: place.start, end: place.end, text: build(now, place.prefix, style) });
		return;
	}
	edits.push(...found);
}

function changeLine(source: string, old: Node, now: Node, edits: Edit[], context: LineContext): void {
	const at = placeOf(old)?.inline;
	if (!at) throw new Cannot();
	const { content: before } = old;
	const { content: after } = now;
	let from = 0;
	let end = { a: before.size, b: after.size };
	if (!context.style.whole) {
		from = shared(before, after);
		const tail = Math.min(shared(before, after, true), Math.min(before.size, after.size) - from);
		end = { a: before.size - tail, b: after.size - tail };
		// A letter written as a reference for the marker beside it is one again once it can be, and one more is taken for a new marker.
		const isReference = (index: number) => isWordChar(before.textBetween(index, index + 1)) && /^&#\d+;$/.test(source.slice(at.from[index], at.to[index]));
		const inPair = (index: number) => index < before.size && /^[\uDC00-\uDFFF]$/.test(before.textBetween(index, index + 1));
		const wider = context.style.references ? 1 : 0;
		for (let taken = 0; from > 0 && (taken < wider || isReference(from - 1) || inPair(from)); taken += 1) from -= 1;
		for (let taken = 0; end.a < before.size && (taken < wider || isReference(end.a) || inPair(end.a)); taken += 1) end = { a: end.a + 1, b: end.b + 1 };
	}
	edits.push({
		start: from ? at.to[from - 1]! : at.start,
		end: end.a < before.size ? at.from[end.a]! : at.end,
		text: lineText(after.cut(from, end.b), from ? at.marks[from - 1]! : [], end.a < before.size ? at.marks[end.a]! : [], { ...context, lineStart: context.lineStart && !from }),
	});
}

/** The changed lines of a fenced block. */
function changeCode(source: string, old: Node, now: Node, edits: Edit[]): void {
	const { end, prefix: around, start } = placeOf(old)!;
	const lead = source.slice(source.lastIndexOf("\n", start - 1) + 1, start);
	const prefix = lead.startsWith(around) && !lead.slice(around.length).trim() ? lead : around;
	const lines = [...source.slice(start, end).matchAll(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g)];
	const fence = /^(?:`{3,}|~{3,})/.exec(lines[0]?.[0] ?? "")?.[0];
	const before = old.textContent ? old.textContent.split("\n") : [];
	const after = now.textContent ? now.textContent.split("\n") : [];
	if (!fence || old.attrs.info !== now.attrs.info || lines.length !== before.length + 2 || !lines.at(-1)![0].replace(/^[ \t>]*/, "").startsWith(fence)) throw new Cannot();
	let head = 0;
	while (head < before.length && head < after.length && before[head] === after[head]) head += 1;
	let tail = 0;
	while (tail < before.length - head && tail < after.length - head && before.at(-1 - tail) === after.at(-1 - tail)) tail += 1;
	const text = after.slice(head, after.length - tail).map((line) => `${line ? prefix + line : prefix.trimEnd()}\n`).join("");
	edits.push({ start: start + lines[head + 1]!.index, end: start + lines[before.length - tail + 1]!.index, text });
}

function changeChildren(source: string, before: readonly Node[], after: readonly Node[], edits: Edit[], style: Style, prefix: string, loose: boolean): void {
	const spans = before.map((node) => {
		const place = placeOf(node);
		if (!place) throw new Cannot();
		return place;
	});
	for (const hunk of pairedHunks(before.map(rawKey), after.map(rawKey))) {
		if (hunk.to - hunk.from === 1 && hunk.end - hunk.start === 1) change(source, before[hunk.from]!, after[hunk.start]!, edits, style);
		else if (hunk.to > hunk.from) edits.push(...removal(spans.slice(hunk.from, hunk.to), spans));
		else {
			const added = after.slice(hunk.start, hunk.end);
			if (hunk.from) {
				const at = spans[hunk.from - 1]!.end;
				edits.push({ start: at, end: at, text: added.map((node) => between(node, prefix, loose) + build(node, prefix, style)).join("") });
			} else {
				const at = spans[0]!.start;
				edits.push({ start: at, end: at, text: added.map((node, i) => build(node, prefix, style) + between(added[i + 1] ?? before[0]!, prefix, loose)).join("") });
			}
		}
	}
}

function changeList(source: string, old: Node, now: Node, edits: Edit[], style: Style): void {
	const { prefix } = placeOf(old)!;
	const { loose, start } = old.attrs as { loose: boolean; start?: number };
	const before = childrenOf(old);
	const after = childrenOf(now);
	const spans = before.map((item) => placeOf(item)!);
	const ordered = old.type === nodes.ordered_list;
	if (start !== now.attrs.start) throw new Cannot();
	const numbers = ordered ? spans.map(({ marker }) => Number.parseInt(marker!, 10)) : [];
	const constant = numbers.length > 1 && numbers.every((number) => number === start);
	const counted = numbers.every((number, i) => number === start! + i);
	const markerAt = (index: number, beside: number) => {
		const { marker } = spans[beside]!;
		return ordered ? marker!.replace(/^\d+/, String(constant ? start : start! + index)) : marker!;
	};
	let shift = 0;
	let next = 0;
	/** The numbers after an item put in or taken out go on from it, while they are as long as they were. */
	const renumber = (to: number) => {
		for (; next < to; next += 1) {
			if (!ordered || !counted || constant || !shift) continue;
			const { marker, start: at } = spans[next]!;
			const digits = /^\d+/.exec(marker!)![0];
			const number = String(start! + next + shift);
			if (number.length === digits.length) edits.push({ start: at, end: at + digits.length, text: number });
			else if (next + shift === 0) throw new Cannot();
		}
	};
	for (const hunk of pairedHunks(before.map(rawKey), after.map(rawKey))) {
		renumber(hunk.from);
		if (hunk.to - hunk.from === 1 && hunk.end - hunk.start === 1) {
			renumber(hunk.to);
			changeItem(source, before[hunk.from]!, after[hunk.start]!, edits, style, loose, prefix, markerAt(hunk.start, hunk.from));
			continue;
		}
		if (hunk.to > hunk.from) edits.push(...removal(spans.slice(hunk.from, hunk.to), spans));
		else {
			const beside = Math.max(0, hunk.from - 1);
			const added = after.slice(hunk.start, hunk.end).map((item, i) => buildItem(item, markerAt(hunk.start + i, beside), prefix, loose, style));
			const at = hunk.from ? spans[beside]!.end : spans[0]!.start;
			const space = betweenItems(prefix, loose);
			edits.push({ start: at, end: at, text: added.map((text) => (hunk.from ? space + text : text + space)).join("") });
		}
		next = hunk.to;
		shift = hunk.end - hunk.to;
	}
	renumber(before.length);
}

function changeItem(source: string, old: Node, now: Node, edits: Edit[], style: Style, loose: boolean, prefix: string, marker: string): void {
	const place = placeOf(old)!;
	const found: Edit[] = [];
	try {
		const at = place.start + place.marker!.length;
		const box = /^\[[ \t\r\nxX]\][ \t]+/.exec(source.slice(at, place.end))?.[0];
		if (!placeOf(old.child(0))) throw new Cannot();
		if (old.attrs.checked !== now.attrs.checked) {
			if (old.attrs.checked === null) found.push({ start: at, end: at, text: `[${now.attrs.checked ? "x" : " "}] ` });
			else if (!box) throw new Cannot();
			else if (now.attrs.checked === null) found.push({ start: at, end: at + box.length, text: "" });
			else found.push({ start: at + 1, end: at + 2, text: now.attrs.checked ? "x" : " " });
		}
		changeChildren(source, childrenOf(old), childrenOf(now), found, style, place.inner!, loose);
	} catch (error) {
		if (!(error instanceof Cannot)) throw error;
		edits.push({ start: place.start, end: place.end, text: buildItem(now, marker, prefix, loose, style) });
		return;
	}
	edits.push(...found);
}

/** The changed cells and rows. A changed column writes the table anew, as its every line changes. */
function changeTable(source: string, old: Node, now: Node, edits: Edit[], style: Style): void {
	const { prefix } = placeOf(old)!;
	const before = childrenOf(old);
	const after = childrenOf(now);
	const columns = before[0]!.childCount;
	const aligns = (row: Node) => childrenOf(row).map((cell) => cell.attrs.align).join();
	if (after.some((row) => row.childCount !== columns) || aligns(before[0]!) !== aligns(after[0]!)) throw new Cannot();
	const spans = before.map((row) => placeOf(row)!);
	const rowText = ({ end, start }: Span) => source.slice(start, end);
	const padded = new Set(spans.map((span) => rowText(span).length)).size === 1;
	const lineEnd = (from: number) => from + /^[^\r\n]*/.exec(source.slice(from))![0].length;
	const ruleStart = lineEnd(spans[0]!.end) + /^(?:\r\n|\r|\n)?/.exec(source.slice(lineEnd(spans[0]!.end)))![0].length;
	const endOf = (row: number) => (row ? spans[row]!.end : lineEnd(ruleStart));
	for (const hunk of pairedHunks(before.map(rawKey), after.map(rawKey))) {
		if (hunk.to - hunk.from === 1 && hunk.end - hunk.start === 1) {
			childrenOf(before[hunk.from]!).forEach((cell, column) => changeCell(source, cell, after[hunk.start]!.child(column), edits, style, padded));
			continue;
		}
		if (!hunk.from) throw new Cannot();
		if (hunk.to > hunk.from) edits.push({ start: endOf(hunk.from - 1), end: endOf(hunk.to - 1), text: "" });
		else {
			const widths = childrenOf(before[0]!).map((cell) => (padded ? rowText(placeOf(cell)!).replace(/^\s*\|/, "").replace(/\|\s*$/, "").length - 2 : 0));
			const at = endOf(hunk.from - 1);
			const lines = after.slice(hunk.start, hunk.end).map((row) => `\n${prefix}| ${childrenOf(row).map((cell, column) => cellText(cell, style).padEnd(Math.max(0, widths[column]!))).join(" | ")} |`);
			edits.push({ start: at, end: at, text: lines.join("") });
		}
	}
}

function changeCell(source: string, old: Node, now: Node, edits: Edit[], style: Style, padded: boolean): void {
	if (rawKey(old) === rawKey(now)) return;
	const place = placeOf(old);
	if (!place) throw new Cannot();
	const line = old.child(0);
	const at = placeOf(line)?.inline;
	if (!at) {
		const raw = source.slice(place.start, place.end);
		const lead = /^\s*\|?/.exec(raw)![0].length;
		const space = /^[ \t]*/.exec(raw.slice(lead))![0].length;
		const text = ` ${cellText(now, style)} `;
		edits.push({ start: place.start + lead, end: place.start + lead + space, text: padded ? text.padEnd(space) : text });
		return;
	}
	const found: Edit[] = [];
	changeLine(source, line, now.child(0), found, { cell: true, prefix: "", style });
	edits.push(...found);
	if (!padded) return;
	// The bars stay in line while there is room.
	const grown = found.reduce((sum, { end, start, text }) => sum + text.length - (end - start), 0);
	const room = /^[ \t]*/.exec(source.slice(at.end, place.end))![0].length;
	if (grown > 0 && room > 1) edits.push({ start: at.end, end: at.end + Math.min(grown, room - 1), text: "" });
	else if (grown < 0) edits.push({ start: at.end, end: at.end, text: " ".repeat(-grown) });
}
