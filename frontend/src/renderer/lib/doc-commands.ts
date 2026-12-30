import type { RootContent } from "hast";
import { baseKeymap, chainCommands, exitCode, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { InputRule, inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import { Fragment, type MarkType, type Node, type NodeType, type ResolvedPos } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type Command, type EditorState, type Transaction } from "prosemirror-state";
import { addRowAfter, goToNextCell, isInTable, tableEditing } from "prosemirror-tables";
import { Decoration, DecorationSet } from "prosemirror-view";
import { canonicalLanguage, highlightSync } from "./code-highlight";
import { childrenOf, joins } from "./doc-file";
import { docSchema, isListNode } from "./doc-schema";

const { marks, nodes } = docSchema;
const type = (name: string): NodeType => nodes[name]!;

export type DocMark = "strong" | "em" | "strike" | "code";
export type DocList = "bullet_list" | "ordered_list" | "check_list";
export type DocStyle = "text" | "heading1" | "heading2" | "heading3" | "quote" | "code";

const ITEM = type("list_item");

export const markCommand = (name: DocMark): Command => toggleMark(marks[name]!);

export function hasMark(state: EditorState, mark: MarkType): boolean {
	const { $from, empty, from, to } = state.selection;
	if (empty) return Boolean(mark.isInSet(state.storedMarks ?? $from.marks()));
	return state.doc.rangeHasMark(from, to, mark);
}

/** The depth of the innermost ancestor `test` takes, or -1. */
function depthOf($pos: ResolvedPos, test: (node: Node) => boolean): number {
	for (let depth = $pos.depth; depth > 0; depth -= 1) if (test($pos.node(depth))) return depth;
	return -1;
}

export function currentList(state: EditorState): DocList | null {
	const { $from } = state.selection;
	const depth = depthOf($from, isListNode);
	if (depth < 0) return null;
	return $from.node(depth + 1).attrs.checked === null ? $from.node(depth).type.name as DocList : "check_list";
}

export function currentStyle(state: EditorState): DocStyle | null {
	const { $from } = state.selection;
	const { parent } = $from;
	if (parent.type === nodes.heading) return parent.attrs.level <= 3 ? `heading${parent.attrs.level as 1 | 2 | 3}` : null;
	if (parent.type === nodes.code_block) return "code";
	if (parent.type !== nodes.paragraph) return null;
	return depthOf($from, (node) => node.type === nodes.blockquote) > 0 ? "quote" : "text";
}

/** A list turned on, off, or into another kind in place. */
export function listCommand(name: DocList): Command {
	const checks = name === "check_list";
	const list = type(checks ? "bullet_list" : name);
	return (state, dispatch) => {
		const { $from, $to } = state.selection;
		const depth = depthOf($from, isListNode);
		if (depth < 0) {
			return wrapInList(list)(state, dispatch && ((tr) => {
				if (checks) tr.doc.nodesBetween(tr.selection.from, tr.selection.to, (node, at) => { if (node.type === ITEM) tr.setNodeAttribute(at, "checked", false); });
				dispatch(tr);
			}));
		}
		const current = $from.node(depth);
		if (currentList(state) === name) return liftListItem(ITEM)(state, dispatch);
		if ($to.pos > $from.end(depth)) return false;
		if (dispatch) {
			const items = childrenOf(current).map((item) => ITEM.create({ checked: checks ? item.attrs.checked ?? false : null }, item.content));
			const at = $from.before(depth);
			const marker = current.type === list ? current.attrs.marker : null;
			const tr = state.tr.replaceWith(at, at + current.nodeSize, list.create({ marker, loose: current.attrs.loose }, items));
			// The new list is as long as the old one, so every place in it is where it was.
			dispatch(tr.setSelection(TextSelection.between(tr.doc.resolve($from.pos), tr.doc.resolve($to.pos))).scrollIntoView());
		}
		return true;
	};
}

const unquote: Command = (state, dispatch) => (depthOf(state.selection.$from, (node) => node.type === nodes.blockquote) > 0 ? lift(state, dispatch) : false);

export function styleCommand(style: DocStyle): Command {
	if (style === "quote") return chainCommands(unquote, wrapIn(type("blockquote")));
	if (style === "code") return setBlockType(type("code_block"));
	if (style === "text") return (state, dispatch) => (currentStyle(state) === "quote" ? unquote(state, dispatch) : setBlockType(type("paragraph"))(state, dispatch));
	return setBlockType(type("heading"), { level: Number(style.at(-1)) });
}

/** Puts a block after the one the selection is in, or in its place when that is an empty line. */
export function insertBlock(node: Node): Command {
	return (state, dispatch) => {
		const { $from, $to } = state.selection;
		const line = $from.depth === 1 && $from.parent.type === nodes.paragraph && !$from.parent.childCount;
		const from = line ? $from.before(1) : $to.depth ? $to.after(1) : $to.pos;
		if (dispatch) {
			const tr = state.tr.replaceWith(from, line ? $from.after(1) : from, node);
			const inside = Selection.findFrom(tr.doc.resolve(from + 1), 1, true);
			const found = node.isAtom || !inside || inside.from > from + node.nodeSize ? NodeSelection.create(tr.doc, from) : inside;
			dispatch(tr.setSelection(found).scrollIntoView());
		}
		return true;
	};
}

export function newTable(rows = 3, columns = 3): Node {
	const row = (cell: NodeType) => type("table_row").create(null, Array.from({ length: columns }, () => cell.createAndFill()!));
	return type("table").create(null, Array.from({ length: rows }, (_, i) => row(type(i ? "table_cell" : "table_header"))));
}

/** The link the selection starts in, with the text it covers. */
export function currentLink(state: EditorState): { href: string; from: number; to: number } | null {
	const { $from, empty, from, to } = state.selection;
	const { parent } = $from;
	if (!parent.inlineContent) return null;
	const at = $from.parentOffset;
	const start = $from.start();
	let found: { href: string; from: number; to: number } | null = null;
	parent.forEach((child, offset) => {
		const mark = marks.link!.isInSet(child.marks);
		if (!mark) return;
		const end = offset + child.nodeSize;
		if (found && found.href === mark.attrs.href && found.to === start + offset) found.to = start + end;
		else if (!found || !(at >= found.from - start && at <= found.to - start)) found = { href: mark.attrs.href as string, from: start + offset, to: start + end };
	});
	const link = found as { href: string; from: number; to: number } | null;
	if (!link || from < link.from || from > link.to) return null;
	if (!empty && (from === link.to || to <= link.from)) return null;
	return link;
}

/** Links the selection, or the whole link it is in; with nothing selected the address itself goes in. Null takes the link off. */
export function linkCommand(href: string | null): Command {
	return (state, dispatch) => {
		const link = currentLink(state);
		const { empty, from, to } = state.selection;
		const range = link ? { from: Math.min(link.from, from), to: Math.max(link.to, to) } : { from, to };
		const tr = state.tr;
		if (href === null) tr.removeMark(range.from, range.to, marks.link!);
		else if (empty && !link) {
			if (!state.selection.$from.parent.type.allowsMarkType(marks.link!)) return false;
			tr.replaceSelectionWith(docSchema.text(href, marks.link!.create({ href }).addToSet(state.storedMarks ?? state.selection.$from.marks())), false);
		} else tr.removeMark(range.from, range.to, marks.link!).addMark(range.from, range.to, marks.link!.create({ href }));
		if (dispatch) dispatch(tr);
		return true;
	};
}

/** A typed address as a link takes it: a bare domain gets https, an address gets mailto. Null for one that opens nothing. */
export function linkAddress(typed: string): string | null {
	const text = typed.trim();
	if (!text || /\s/.test(text)) return null;
	if (/^(https?:\/\/|mailto:|#)./i.test(text)) return text;
	if (/^[^@/]+@[^@/]+\.[^@/]+$/.test(text)) return `mailto:${text}`;
	return /^[a-z][a-z0-9+.-]*:(?!\d)/i.test(text) || !/^[^/]+\.[^/]+/.test(text) ? null : `https://${text}`;
}

/** A heading, a cell and code have only whole lines in Markdown. */
const lineBreak: Command = (state, dispatch) => {
	if (state.selection.$from.parent.type !== nodes.paragraph || isInTable(state)) return state.selection.$from.parent.type !== nodes.code_block;
	dispatch?.(state.tr.replaceSelectionWith(type("hard_break").create()).scrollIntoView());
	return true;
};

/** Backspace at the start of a heading or code makes it text first. */
const plainFirst: Command = (state, dispatch) => {
	const { $cursor } = state.selection as TextSelection;
	if (!$cursor || $cursor.parentOffset || ($cursor.parent.type !== nodes.heading && $cursor.parent.type !== nodes.code_block)) return false;
	return setBlockType(type("paragraph"))(state, dispatch);
};

/** Backspace at the start of an item goes on in the item above, with no empty line between. */
const joinItemAbove: Command = (state, dispatch) => {
	const { $cursor } = state.selection as TextSelection;
	const depth = $cursor ? $cursor.depth - 1 : 0;
	if (!$cursor || $cursor.parentOffset || depth < 1 || $cursor.node(depth).type !== ITEM || $cursor.index(depth) || !$cursor.index(depth - 1)) return false;
	const above = $cursor.node(depth - 1).child($cursor.index(depth - 1) - 1);
	if (above.lastChild?.type !== $cursor.parent.type) return false;
	dispatch?.(state.tr.join($cursor.before(depth), 2).scrollIntoView());
	return true;
};

const nextCellOrRow: Command = (state, dispatch, view) => {
	if (goToNextCell(1)(state, dispatch)) return true;
	if (!isInTable(state)) return false;
	if (!dispatch || !view) return true;
	addRowAfter(state, dispatch);
	return goToNextCell(1)(view.state, dispatch);
};

/** Enter goes on in the next item, with an empty checkbox after one that has any. */
const nextItem: Command = (state, dispatch, view) => {
	const { $from } = state.selection;
	if ($from.parent.type === nodes.code_block) return false;
	const item = $from.depth > 1 ? $from.node(-1) : null;
	return splitListItem(ITEM, { checked: item?.type === ITEM && item.attrs.checked !== null ? false : null })(state, dispatch, view);
};

/** Marks written out by hand, such as `**bold**`, become the mark. */
function markRule(pattern: RegExp, mark: DocMark): InputRule {
	return new InputRule(pattern, (state, match, start, end) => {
		const [all, written, words] = match as unknown as [string, string, string];
		const edge = (written.length - words.length) / 2;
		const from = start + all.length - written.length;
		if (!state.doc.resolve(from).parent.type.allowsMarkType(marks[mark]!)) return null;
		// The last character typed is not in the document yet.
		const tr = state.tr.delete(end - edge + 1, end).delete(from, from + edge);
		return tr.addMark(from, from + words.length, marks[mark]!.create()).removeStoredMark(marks[mark]!);
	});
}

/** Keeps a document one Markdown can hold: a table's first row its head, each column in line, and lists that meet one list. */
const markdownShape = new Plugin({
	appendTransaction: (transactions, before, { doc, tr }) => {
		if (!transactions.some((each) => each.docChanged)) return null;
		const known = new Set(childrenOf(before.doc));
		const meeting: number[] = [];
		const visit = (parent: Node, start: number) => parent.forEach((child, offset, index) => {
			const at = start + offset;
			if (index && joins(parent.child(index - 1), child)) meeting.push(at);
			if (parent === doc && known.has(child)) return;
			if (child.type !== nodes.table) {
				if (!child.inlineContent) visit(child, at + 1);
				return;
			}
			const aligns = childrenOf(child.child(0)).map((cell) => cell.attrs.align);
			child.forEach((row, rowOffset, rowIndex) => row.forEach((cell, cellOffset, column) => {
				const kind = type(rowIndex ? "table_cell" : "table_header");
				const align = aligns[column] ?? null;
				if (cell.type !== kind || cell.attrs.align !== align) tr.setNodeMarkup(at + rowOffset + cellOffset + 2, kind, { ...cell.attrs, align });
			}));
		});
		visit(doc, 0);
		for (const at of meeting.reverse()) tr.join(at);
		return tr.docChanged ? tr : null;
	},
});

const colours = new WeakMap<Node, { from: number; to: number; className: string }[]>();

function coloursOf(code: Node): { from: number; to: number; className: string }[] {
	const known = colours.get(code);
	if (known) return known;
	const found: { from: number; to: number; className: string }[] = [];
	const language = canonicalLanguage((code.attrs.info as string).split(/\s/)[0]);
	let at = 0;
	const visit = (each: RootContent) => {
		if (each.type === "text") at += each.value.length;
		if (each.type !== "element") return;
		const from = at;
		each.children.forEach(visit);
		const { className } = each.properties;
		if (Array.isArray(className)) found.push({ from, to: at, className: className.join(" ") });
	};
	if (language) highlightSync(code.textContent, language)?.children.forEach(visit);
	colours.set(code, found);
	return found;
}

function codeColours(doc: Node): DecorationSet {
	const found: Decoration[] = [];
	doc.descendants((node, at) => {
		if (node.type === nodes.code_block) for (const { className, from, to } of coloursOf(node)) found.push(Decoration.inline(at + 1 + from, at + 1 + to, { class: className }));
		return !node.inlineContent;
	});
	return DecorationSet.create(doc, found);
}

const codeKey = new PluginKey<DecorationSet>("doc-code");
const codeHighlight = new Plugin<DecorationSet>({
	key: codeKey,
	state: {
		init: (_config, { doc }) => codeColours(doc),
		apply: (tr: Transaction, shown) => (tr.docChanged ? codeColours(tr.doc) : shown),
	},
	props: { decorations: (state) => codeKey.getState(state) },
});

/** Chrome loses what is typed on an empty last line of code, so it is put in here. */
const codeTyping = new Plugin({
	props: {
		handleDOMEvents: {
			beforeinput: (view, event) => {
				if (event.inputType !== "insertText" || !event.data || view.composing || !view.editable) return false;
				const { $from, $to } = view.state.selection;
				if ($from.parent.type !== nodes.code_block || !$from.sameParent($to)) return false;
				event.preventDefault();
				view.dispatch(view.state.tr.insertText(event.data).scrollIntoView());
				return true;
			},
		},
	},
});

/** What typing and keys do in a document. */
export function docPlugins(): Plugin[] {
	return [
		inputRules({
			rules: [
				textblockTypeInputRule(/^(#{1,6})\s$/, type("heading"), (match) => ({ level: match[1]!.length })),
				textblockTypeInputRule(/^```$/, type("code_block")),
				wrappingInputRule(/^\s*>\s$/, type("blockquote")),
				wrappingInputRule(/^\s*[-+*]\s$/, type("bullet_list")),
				wrappingInputRule(/^(\d{1,4})\.\s$/, type("ordered_list"), (match) => ({ start: Number(match[1]) }), (match, node) => node.childCount + (node.attrs.start as number) === Number(match[1])),
				new InputRule(/^\s*\[([ x]?)\]\s$/i, (state, match, from, to) => {
					const $from = state.doc.resolve(from);
					const checked = match[1]!.toLowerCase() === "x";
					const item = $from.depth > 1 ? $from.node(-1) : null;
					if (item?.type === ITEM) return $from.index(-1) || item.attrs.checked !== null ? null : state.tr.delete(from, to).setNodeAttribute($from.before(-1), "checked", checked);
					const tr = state.tr.delete(from, to);
					const line = tr.doc.resolve(from);
					if (line.parent.type !== nodes.paragraph || isInTable(state)) return null;
					const at = line.before();
					tr.replaceWith(at, line.after(), type("bullet_list").create(null, ITEM.create({ checked }, line.parent)));
					return tr.setSelection(TextSelection.create(tr.doc, at + 3));
				}),
				markRule(/(?:^|[^*])(\*\*([^\s*](?:[^*]*[^\s*])?)\*\*)$/, "strong"),
				markRule(/(?:^|[^*\w])(\*([^\s*](?:[^*]*[^\s*])?)\*)$/, "em"),
				markRule(/(?:^|[^_\w])(_([^\s_](?:[^_]*[^\s_])?)_)$/, "em"),
				markRule(/(?:^|[^~])(~~([^\s~](?:[^~]*[^\s~])?)~~)$/, "strike"),
				markRule(/(?:^|[^`])(`([^`]+)`)$/, "code"),
				new InputRule(/!\[([^\]]*)\]\(([^()\s]+)\)$/, (state, match, from, to) => state.tr.replaceWith(from, to, type("image").create({ src: match[2], alt: match[1] }))),
				new InputRule(/^---$/, (state, _match, from) => {
					const $from = state.doc.resolve(from);
					if ($from.depth !== 1 || $from.parent.type !== nodes.paragraph || $from.parent.content.size > 2) return null;
					const at = $from.before();
					const tr = state.tr.replaceWith(at, $from.after(), Fragment.from([type("horizontal_rule").create(), type("paragraph").create()]));
					return tr.setSelection(TextSelection.create(tr.doc, at + 2));
				}),
			],
		}),
		keymap({
			"Mod-z": undo,
			"Shift-Mod-z": redo,
			"Mod-y": redo,
			"Mod-b": markCommand("strong"),
			"Mod-i": markCommand("em"),
			"Mod-e": markCommand("code"),
			"Shift-Mod-x": markCommand("strike"),
			Backspace: chainCommands(undoInputRule, plainFirst, joinItemAbove),
			Enter: chainCommands(nextCellOrRow, nextItem),
			"Mod-Enter": exitCode,
			"Shift-Enter": lineBreak,
			Tab: chainCommands(nextCellOrRow, sinkListItem(ITEM)),
			"Shift-Tab": chainCommands(goToNextCell(-1), liftListItem(ITEM)),
		}),
		keymap(baseKeymap),
		markdownShape,
		codeHighlight,
		codeTyping,
		tableEditing(),
		history(),
	];
}
