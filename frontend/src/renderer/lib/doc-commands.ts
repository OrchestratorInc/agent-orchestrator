import { baseKeymap, chainCommands, exitCode, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { InputRule, inputRules, textblockTypeInputRule, undoInputRule, wrappingInputRule } from "prosemirror-inputrules";
import { keymap } from "prosemirror-keymap";
import { Fragment, type MarkType, type Node, type NodeType, type ResolvedPos } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { NodeSelection, Plugin, Selection, TextSelection, type Command, type EditorState } from "prosemirror-state";
import { addRowAfter, goToNextCell, isInTable, tableEditing } from "prosemirror-tables";
import { Decoration, DecorationSet } from "prosemirror-view";
import { docSchema, isListNode } from "./doc-schema";

const { marks, nodes } = docSchema;
const type = (name: string): NodeType => nodes[name]!;

export type DocMark = "strong" | "em" | "underline" | "strike" | "code";
export type DocList = "bullet_list" | "ordered_list" | "check_list";
export type DocStyle = "text" | "heading1" | "heading2" | "heading3" | "quote" | "code";

const ITEMS = [type("list_item"), type("check_item")];
const itemOf = (list: NodeType) => (list === nodes.check_list ? type("check_item") : type("list_item"));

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
	return depth < 0 ? null : $from.node(depth).type.name as DocList;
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
	const list = type(name);
	return (state, dispatch) => {
		const { $from, $to } = state.selection;
		const depth = depthOf($from, isListNode);
		if (depth < 0) return wrapInList(list)(state, dispatch);
		const current = $from.node(depth);
		if (current.type === list) return liftListItem(itemOf(list))(state, dispatch);
		if ($to.pos > $from.end(depth)) return false;
		if (dispatch) {
			const items: Node[] = [];
			current.forEach((item) => { items.push(itemOf(list).create({ extra: item.attrs.extra }, item.content)); });
			const at = $from.before(depth);
			const tr = state.tr.replaceWith(at, at + current.nodeSize, list.create({ extra: current.attrs.extra }, items));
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

export const newPicture = (src: string): Node => type("figure").create({ src, alt: "" });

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

const lineBreak: Command = (state, dispatch) => {
	if (state.selection.$from.parent.type === nodes.code_block) return false;
	dispatch?.(state.tr.replaceSelectionWith(type("hard_break").create()).scrollIntoView());
	return true;
};

/** Enter in a caption goes on below the picture, rather than cutting it in two. */
const leaveCaption: Command = (state, dispatch) => {
	const { $from, $to } = state.selection;
	if ($from.parent.type !== nodes.figure || !$from.sameParent($to)) return false;
	if (dispatch) {
		const after = $from.after();
		const tr = state.tr.insert(after, type("paragraph").create());
		dispatch(tr.setSelection(TextSelection.create(tr.doc, after + 1)).scrollIntoView());
	}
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
	if (!$cursor || $cursor.parentOffset || depth < 1 || !ITEMS.includes($cursor.node(depth).type) || $cursor.index(depth) || !$cursor.index(depth - 1)) return false;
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

/** Marks the picture whose caption is being written, so an empty one shows. */
const captionHere = new Plugin({
	props: {
		decorations: (state) => {
			const { $from } = state.selection;
			if ($from.parent.type !== nodes.figure) return null;
			return DecorationSet.create(state.doc, [Decoration.node($from.before(), $from.after(), { class: "doc-editor__here" })]);
		},
	},
});

/** What typing and keys do in a document. */
export function docPlugins(editable: boolean): Plugin[] {
	if (!editable) return [];
	return [
		inputRules({
			rules: [
				textblockTypeInputRule(/^(#{1,3})\s$/, type("heading"), (match) => ({ level: match[1]!.length })),
				textblockTypeInputRule(/^```$/, type("code_block")),
				wrappingInputRule(/^\s*>\s$/, type("blockquote")),
				wrappingInputRule(/^\s*[-+*]\s$/, type("bullet_list")),
				wrappingInputRule(/^(\d{1,4})\.\s$/, type("ordered_list"), (match) => ({ start: Number(match[1]) }), (match, node) => node.childCount + (node.attrs.start as number) === Number(match[1])),
				new InputRule(/^\s*\[ ?\]\s$/, (state, _match, from, to) => {
					const $from = state.doc.resolve(from);
					const list = $from.depth > 2 ? $from.node(-2) : null;
					if (list?.type !== nodes.bullet_list || list.childCount > 1) return null;
					const at = $from.before(-2);
					const tr = state.tr.delete(from, to);
					const item = tr.doc.nodeAt(at)!.child(0);
					tr.replaceWith(at, at + tr.doc.nodeAt(at)!.nodeSize, type("check_list").create(null, [type("check_item").create(null, item.content)]));
					return tr.setSelection(TextSelection.create(tr.doc, from));
				}),
				wrappingInputRule(/^\s*\[ ?\]\s$/, type("check_list")),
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
			"Mod-u": markCommand("underline"),
			"Mod-e": markCommand("code"),
			"Shift-Mod-x": markCommand("strike"),
			Backspace: chainCommands(undoInputRule, plainFirst, joinItemAbove),
			Enter: chainCommands(leaveCaption, splitListItem(type("list_item"), { extra: null }), splitListItem(type("check_item"), { checked: false, extra: null })),
			"Mod-Enter": exitCode,
			"Shift-Enter": lineBreak,
			Tab: chainCommands(nextCellOrRow, sinkListItem(ITEMS)),
			"Shift-Tab": chainCommands(goToNextCell(-1), liftListItem(ITEMS)),
		}),
		keymap(baseKeymap),
		captionHere,
		tableEditing(),
		history(),
	];
}
