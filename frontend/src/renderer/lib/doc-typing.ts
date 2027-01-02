import type { Link, Nodes } from "mdast";
import { closeHistory, undo } from "prosemirror-history";
import type { Mark, Node, NodeType } from "prosemirror-model";
import { Plugin, PluginKey, TextSelection, type Command, type EditorState, type Transaction } from "prosemirror-state";
import { isInTable } from "prosemirror-tables";
import { findWrapping } from "prosemirror-transform";
import { createEnterRuleCommand, type EnterRule } from "prosemirror-enter-rules";
import { childrenOf, readDoc, readLine } from "./doc-file";
import { calloutOf, docSchema } from "./doc-schema";

const { marks, nodes } = docSchema;
const type = (name: string): NodeType => nodes[name]!;
const ITEM = type("list_item");

/** An address the file has with nothing around it. */
const isAddress = (mark: Mark) => mark.type === marks.link && mark.attrs.open === "";

/**
 * A line as the Markdown parser is to read it, a character for each place in it.
 * What is formatted already stands as plain words, so only signs typed as text count.
 */
function signsOf(line: Node): string {
	let text = "";
	line.forEach((child) => {
		if (!child.isText) text += child.type === nodes.hard_break ? " " : "x";
		else if (child.marks.some((mark) => !isAddress(mark))) text += child.text!.replace(/[\\`*_~$[\]<>!()]/g, ",");
		else text += child.text!.replace(/\\/g, ",");
	});
	return text;
}

type Spot = { from: number; to: number };
const spotOf = (node: Nodes): Spot => ({ from: node.position!.start.offset! - 2, to: node.position!.end.offset! - 2 });
const DELIMITED: Partial<Record<Nodes["type"], string>> = { strong: "strong", emphasis: "em", delete: "strike" };

/** Turns what the parser read at `line` into what it means, the signs around it gone. */
function mean(tr: Transaction, line: number, text: string, read: Nodes): void {
	const signs: Spot[] = [];
	const swaps: (Spot & { node: Node })[] = [];
	const put = ({ from, to }: Spot, mark: Mark) => tr.addMark(line + from, line + to, mark);
	const visit = (node: Nodes) => {
		const whole = spotOf(node);
		const mark = DELIMITED[node.type];
		if ((mark || node.type === "link") && "children" in node && node.children.length) {
			const inner = { from: spotOf(node.children[0]!).from, to: spotOf(node.children.at(-1)!).to };
			const open = text.slice(whole.from, inner.from);
			if (mark) put(inner, marks[mark]!.create({ open }));
			else {
				const { title, url } = node as Link;
				put(inner, marks.link!.create({ href: url, title: title ?? null, ...(open === "[" ? {} : { open, close: text.slice(inner.to, whole.to) }) }));
			}
			signs.push({ from: whole.from, to: inner.from }, { from: inner.to, to: whole.to });
			node.children.forEach(visit);
		} else if (node.type === "inlineCode") {
			const fence = /^`+/.exec(text.slice(whole.from))![0].length;
			const padded = /^ [^]* $/.test(text.slice(whole.from + fence, whole.to - fence)) && node.value.trim() ? 1 : 0;
			const inner = { from: whole.from + fence + padded, to: whole.to - fence - padded };
			put(inner, marks.code!.create());
			signs.push({ from: whole.from, to: inner.from }, { from: inner.to, to: whole.to });
		} else if (node.type === "image") swaps.push({ ...whole, node: nodes.image!.create({ src: node.url, alt: node.alt ?? "", title: node.title ?? null }) });
		else if (node.type === "inlineMath") swaps.push({ ...whole, node: nodes.kept_inline!.create({ kind: node.type, markdown: text.slice(whole.from, whole.to) }) });
	};
	visit(read);
	const edits: (Spot & { node?: Node })[] = [...signs, ...swaps];
	for (const { from, node, to } of edits.sort((a, b) => b.from - a.from)) {
		if (node) tr.replaceWith(line + from, line + to, node.mark(tr.doc.resolve(line + from + 1).marks()));
		else if (to > from) tr.delete(line + from, line + to);
	}
}

/** A letter of a script with spaces between its words. */
const isLetter = (char: string | undefined) => Boolean(char && /[\p{L}\p{N}]/u.test(char) && !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]/u.test(char));

/** Whether the parser's reading is what a person typing meant: not half of a longer sign, a product or a price. */
function isMeant(node: Nodes, text: string): boolean {
	const { from, to } = spotOf(node);
	const sign = text[from]!;
	const before = text[from - 1];
	if (node.type === "link") return sign === "[" || sign === "<" ? node.children.length > 0 : false;
	if (node.type === "image") return Boolean(node.url);
	// Code that is still open takes what is in it as it is.
	if (before === sign || text[to] === sign || /(?:^|[^\p{L}\p{N}`])`+(?!\s)[^`]*$/u.test(text.slice(0, from))) return false;
	if (node.type === "inlineMath") return !/^\$\$|^\$[\s\d]|\s\$$/.test(text.slice(from, to));
	if (node.type === "emphasis" && sign === "*") return !isLetter(before);
	if (node.type === "strong" && sign === "*") return !/\d/.test(before ?? "");
	return node.type === "emphasis" || node.type === "strong" || node.type === "delete" || node.type === "inlineCode";
}

/** Formatting the sign just typed closes, or opens in front of its other half. */
function formatting({ selection, tr }: EditorState, typed: string, math: boolean): Transaction | null {
	const { $from } = selection;
	const line = $from.start();
	const caret = $from.parentOffset;
	const text = signsOf($from.parent);
	// What comes after only says what the sign stands beside.
	const closed = readLine(text.slice(0, caret) + (text[caret] ?? "").replace(/[*_~`$[\]()<>!]/g, ",")).find((node) => spotOf(node).to === caret);
	if (closed && (math || closed.type !== "inlineMath") && isMeant(closed, text)) {
		mean(tr, line, text, closed);
		const end = tr.mapping.map(line + caret);
		return tr.setSelection(TextSelection.create(tr.doc, end)).setStoredMarks($from.marks());
	}
	if (!"*_~`".includes(typed)) return null;
	const run = /(.)\1*$/.exec(text.slice(0, caret))![0].length;
	const opened = readLine(text).find((node) => spotOf(node).from === caret - run && !("children" in node && spotOf(node.children[0]!).from !== caret));
	if (!opened || spotOf(opened).to <= caret || !isMeant(opened, text) || opened.type === "link") return null;
	mean(tr, line, text, opened);
	return tr;
}

/** A backslash before a sign says it is only that sign. */
function escaped({ selection: { $from }, tr }: EditorState): Transaction | null {
	const at = $from.pos - 2;
	if ($from.parentOffset < 2 || $from.parent.textBetween($from.parentOffset - 2, $from.parentOffset - 1) !== "\\") return null;
	return tr.delete(at, at + 1);
}

/** Puts the line into `kind`, or its item into a list of that kind. Null where that has no place. */
function wrapLine(tr: Transaction, kind: NodeType, attrs: Record<string, unknown> | null): Transaction | null {
	const { $from } = tr.selection;
	const range = $from.blockRange();
	const wrapping = range && findWrapping(range, kind, attrs);
	return wrapping ? tr.wrap(range, wrapping) : null;
}

/** Makes the item at the selection one of a list of `kind`, taken out of the list it is in when that is another. */
export function itemInto(tr: Transaction, kind: NodeType, attrs: Record<string, unknown> | null, checked: boolean | null): Transaction {
	const { $from } = tr.selection;
	const depth = $from.depth - 1;
	const list = $from.node(depth - 1);
	const item = $from.node(depth);
	const now = ITEM.create({ checked }, item.content);
	if (list.type === kind) return tr.setNodeMarkup($from.before(depth), null, { ...item.attrs, checked });
	const items = childrenOf(list);
	const index = $from.index(depth - 1);
	const before = items.slice(0, index);
	const after = items.slice(index + 1);
	const at = $from.before(depth - 1);
	const parts = [
		...(before.length ? [list.type.create(list.attrs, before)] : []),
		kind.create({ loose: list.attrs.loose, ...attrs }, now),
		...(after.length ? [list.type.create(list.attrs, after)] : []),
	];
	const pos = $from.pos + (before.length ? 2 : 0);
	tr.replaceWith(at, at + list.nodeSize, parts);
	return tr.setSelection(TextSelection.create(tr.doc, pos));
}

const FENCE = /^(?:`{3,}|~{3,})([^`\s]*)$/;

/** A code block for the line, or the source box of what is drawn from one. */
function fenced({ selection: { $from }, tr }: EditorState, language: string): Transaction | null {
	const { parent } = $from;
	if (/^(mermaid|math)$/i.test(language)) return parent.content.size === $from.parentOffset ? askSource(tr.delete($from.start(), $from.pos), language.toLowerCase() === "math" ? "formula" : "diagram") : null;
	if (!$from.node(-1).canReplaceWith($from.index(-1), $from.indexAfter(-1), type("code_block"))) return null;
	return tr.delete($from.start(), $from.pos).setBlockType($from.start(), $from.start(), type("code_block"), { info: language });
}

const sourceKey = new PluginKey("doc-source");
export type SourceKind = "diagram" | "formula" | "image";
/** Asks for the source of something drawn, which then goes in at the selection. */
export const askSource = (tr: Transaction, kind: SourceKind) => tr.setMeta(sourceKey, kind);
export const askedSource = (tr: Transaction) => tr.getMeta(sourceKey) as SourceKind | undefined;

/** What a line starts with, once the space after it is typed. */
function lineStart(state: EditorState): Transaction | null {
	const { selection: { $from }, tr } = state;
	const { parent } = $from;
	const lead = parent.textBetween(0, $from.parentOffset, "\0", "\0");
	const heading = /^(#{1,6}) $/.exec(lead);
	const signs = () => tr.delete($from.start(), $from.pos);
	if (isInTable(state) || parent.rangeHasMark(0, $from.parentOffset, marks.code!)) return null;
	if (heading) return signs().setBlockType($from.start(), $from.start(), type("heading"), { level: heading[1]!.length });
	if (parent.type !== nodes.paragraph) return null;
	if (lead === "> ") return wrapLine(signs(), type("blockquote"), null);
	const fence = FENCE.exec(lead.slice(0, -1));
	if (fence) return fenced(state, fence[1]!);

	const item = $from.depth > 1 && $from.node(-1).type === ITEM && !$from.index(-1) ? $from.node(-1) : null;
	const box = /^\[([ x]?)\] $/i.exec(lead);
	if (box) {
		const checked = box[1]!.toLowerCase() === "x";
		if (item) return signs().setNodeAttribute($from.before(-1), "checked", checked);
		const made = wrapLine(signs(), type("bullet_list"), null);
		return made && made.setNodeAttribute(made.selection.$from.before(-1), "checked", checked);
	}
	const number = /^(\d{1,9})([.)]) $/.exec(lead);
	if (!number && !/^[-+*] $/.test(lead)) return null;
	const kind = type(number ? "ordered_list" : "bullet_list");
	const attrs = number ? { start: Number(number[1]), marker: number[2] === ")" ? ")" : null } : null;
	if (!item) return wrapLine(signs(), kind, attrs);
	return $from.node(-2).type === kind ? null : itemInto(signs(), kind, attrs, null);
}

/** A line of dashes across the page. */
function divider({ selection: { $from }, tr }: EditorState): Transaction | null {
	const around = $from.node(-1);
	if ($from.parent.type !== nodes.paragraph || $from.parentOffset !== $from.parent.content.size || (around.type !== nodes.doc && around.type !== nodes.blockquote)) return null;
	const at = $from.before();
	tr.replaceWith(at, $from.after(), [type("horizontal_rule").create(), type("paragraph").create()]);
	return tr.setSelection(TextSelection.create(tr.doc, at + 2));
}

function interpret(state: EditorState, typed: string, math: boolean): Transaction | null {
	const { $cursor } = state.selection as TextSelection;
	if (!$cursor || $cursor.parent.type.spec.code || !$cursor.parent.inlineContent || marks.code!.isInSet(state.storedMarks ?? $cursor.marks())) return null;
	if (typed === " ") return lineStart(state);
	if (typed === "-" && $cursor.parent.textContent === "---") return divider(state);
	if (/[*_~`$\])>]/.test(typed)) return (/[*_~`$]/.test(typed) && escaped(state)) || formatting(state, typed, math);
	return null;
}

const typingKey = new PluginKey<boolean>("doc-typing");

/** Undoes only what typing a sign did, so the sign itself stays. */
export const undoTyped: Command = (state, dispatch) => (typingKey.getState(state) ? undo(state, dispatch) : false);

const asTyped = (tr: Transaction) => closeHistory(tr).setMeta(typingKey, true).scrollIntoView();

/** Makes what is typed as Markdown what it means, as the file's own parser reads it. `math`: whether `$x$` is a formula. */
export const markdownTyping = (math: () => boolean) => new Plugin<boolean>({
	key: typingKey,
	state: {
		init: () => false,
		apply: (tr, was) => (tr.getMeta(typingKey) as boolean | undefined) ?? (was && !tr.docChanged && !tr.selectionSet),
	},
	props: {
		handleTextInput(view, _from, _to, text, insert) {
			if (view.composing || text.length !== 1) return false;
			const typed = insert();
			if (!interpret(view.state.apply(typed), text, math())) return false;
			view.dispatch(typed);
			const made = interpret(view.state, text, math());
			if (made) view.dispatch(asTyped(made));
			return true;
		},
		handleDOMEvents: {
			compositionend(view) {
				setTimeout(() => {
					const { $cursor } = view.state.selection as TextSelection;
					const typed = $cursor?.nodeBefore?.text?.at(-1);
					const made = typed && !view.isDestroyed ? interpret(view.state, typed, math()) : null;
					if (made) view.dispatch(asTyped(made));
				});
				return false;
			},
		},
	},
});

const whole = ({ selection: { $from } }: EditorState) => $from.parent.type === nodes.paragraph && $from.parentOffset === $from.parent.content.size;

function firstCell(tr: Transaction, at: number, row: number): Transaction {
	const table = tr.doc.nodeAt(at)!;
	let pos = at + 1;
	for (let i = 0; i < row; i += 1) pos += table.child(i).nodeSize;
	return tr.setSelection(TextSelection.create(tr.doc, pos + 3));
}

/** The cells of a table's line as Markdown has it. */
function cellsOf(line: string): Node[] | null {
	const columns = line.replace(/\\\||`[^`]*`/g, "x").replace(/^\s*\||\|\s*$/g, "").split("|").length;
	const table = columns > 1 ? readDoc(`${line}\n|${"---|".repeat(columns)}`)?.nodes[0] : null;
	return table && table.type === nodes.table && table.child(0).childCount === columns ? childrenOf(table.child(0)) : null;
}

const ENTER: EnterRule[] = [
	{ regex: FENCE, handler: ({ match, state }) => (isInTable(state) || state.selection.$from.parent.type !== nodes.paragraph ? null : fenced(state, match[1]!)) },
	{ regex: /^(?:\*{3,}|_{3,}|-{3,})$/, handler: ({ state }) => (isInTable(state) ? null : divider(state)) },
	{
		regex: /^\$\$$/,
		handler: ({ state }) => (whole(state) && !isInTable(state) ? fenced(state, "math") : null),
	},
	{
		regex: /^\[!(?:note|tip|important|warning|caution)\]$/i,
		handler: ({ match, state }) => {
			const { $from } = state.selection;
			if (!whole(state) || $from.depth !== 2 || $from.node(1).type !== nodes.blockquote || $from.index(1) || calloutOf($from.node(1))) return null;
			return state.tr.delete($from.start(), $from.pos).setNodeAttribute($from.before(1), "alert", match[0].toUpperCase());
		},
	},
	{
		regex: /^\|.*\|$/,
		handler: ({ match: [line], state }) => {
			const { selection: { $from }, tr } = state;
			if (!whole(state)) return null;
			if (!isInTable(state)) {
				const cells = $from.depth === 1 ? cellsOf(line) : null;
				if (!cells) return null;
				const blank = type("table_row").create(null, cells.map(() => type("table_cell").createAndFill()!));
				const at = $from.before();
				return firstCell(tr.replaceWith(at, $from.after(), type("table").create(null, [type("table_row").create(null, cells), blank])), at, 1);
			}
			// Someone writing the table out goes on with its next lines, which land in the first cell.
			const row = $from.node(-2);
			const table = $from.node(-3);
			const index = $from.index(-3);
			const at = $from.before(-3);
			if ($from.index(-2) || index === 0 || childrenOf(row).slice(1).some((cell) => cell.textContent)) return null;
			const parts = line.slice(1, -1).split("|");
			if (parts.every((part) => /^\s*:?-+:?\s*$/.test(part)) && parts.length === row.childCount) {
				tr.delete($from.start(), $from.pos);
				parts.forEach((part, column) => {
					const align = /^\s*:.*:\s*$/.test(part) ? "center" : /:\s*$/.test(part) ? "right" : /^\s*:/.test(part) ? "left" : null;
					let cell = at + 2;
					for (let i = 0; i < column; i += 1) cell += table.child(0).child(i).nodeSize;
					tr.setNodeAttribute(cell, "align", align);
				});
				return tr;
			}
			const cells = cellsOf(line);
			if (cells?.length !== row.childCount) return null;
			const filled = type("table_row").create(null, cells.map((cell, i) => type("table_cell").create(row.child(i).attrs, cell.content)));
			const blank = type("table_row").create(null, childrenOf(row).map((cell) => type("table_cell").create(cell.attrs, type("paragraph").create())));
			const last = index === table.childCount - 1;
			tr.replaceWith($from.before(-2), $from.after(-2), last ? [filled, blank] : [filled]);
			return firstCell(tr, at, index + 1);
		},
	},
];

const enterRules = createEnterRuleCommand({ rules: ENTER.map((rule) => ({ ...rule, stop: true })) });

/** Enter after a line that starts something in Markdown, such as a fence or a table's head. */
export const enterTyped: Command = (state, dispatch, view) => enterRules(state, dispatch && ((tr) => dispatch(asTyped(tr))), view);

const ADDRESS = /:\/\/|www\.|@/;

/** Shows a written out address as the link the file has there, but for one still being typed. */
export const addressLinks = new Plugin({
	appendTransaction: (transactions, before, { doc, selection, tr }) => {
		if (!transactions.some((each) => each.docChanged)) return null;
		const known = new Set(childrenOf(before.doc));
		const link = marks.link!;
		const visit = (parent: Node, start: number) => parent.forEach((child, offset) => {
			const at = start + offset;
			if (parent === doc && known.has(child)) return;
			if (!child.inlineContent) {
				if (!child.isLeaf) visit(child, at + 1);
				return;
			}
			if (child.type.spec.code) return;
			let had = false;
			child.descendants((node) => { had ||= node.marks.some(isAddress); });
			if (!had && !ADDRESS.test(child.textContent)) return;
			let text = "";
			child.forEach((node) => { text += node.isText ? node.marks.some((mark) => mark.type === marks.code || (mark.type === link && !isAddress(mark))) ? "x".repeat(node.nodeSize) : node.text!.replace(/[\\*_~`$[\]<>]/g, (sign) => (sign === "_" || sign === "~" || sign === "$" ? sign : ",")) : " "; });
			const wanted: (Spot & { href: string })[] = [];
			// Read with the signs as they are: `text` only says where an address is and what goes before it.
			const hrefOf = (node: Link): string => {
				const { from, to } = spotOf(node);
				const read = text.slice(from, to);
				return node.url.endsWith(read) ? node.url.slice(0, node.url.length - read.length) + child.textBetween(from, to, null, " ") : node.url;
			};
			const find = (node: Nodes) => {
				if (node.type === "link" && node.children.length) wanted.push({ ...spotOf(node), href: hrefOf(node) });
				else if ("children" in node) node.children.forEach(find);
			};
			readLine(text).forEach(find);
			const caret = selection.empty && selection.$from.parent === child ? selection.$from.parentOffset : -1;
			child.forEach((node, from) => {
				const mark = node.marks.find(isAddress);
				const to = from + node.nodeSize;
				if (mark && !wanted.some((each) => each.from <= from && each.to >= to && each.href === mark.attrs.href)) tr.removeMark(at + 1 + from, at + 1 + to, mark);
			});
			for (const { from, href, to } of wanted) {
				if (to === caret && !child.rangeHasMark(from, to, link)) continue;
				const mark = link.create({ href, open: "", close: "" });
				let whole = true;
				child.nodesBetween(from, to, (node) => { whole &&= mark.isInSet(node.marks); });
				if (!whole) tr.addMark(at + 1 + from, at + 1 + to, mark);
			}
		});
		visit(doc, 0);
		return tr.docChanged ? tr : null;
	},
});
