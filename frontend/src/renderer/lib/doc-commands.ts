import { triggerAutocomplete } from "@prosekit/extensions/autocomplete";
import { baseKeymap, chainCommands, createParagraphNear, exitCode, lift, setBlockType, toggleMark, wrapIn } from "prosemirror-commands";
import { history, redo, undo } from "prosemirror-history";
import { createHighlightPlugin } from "prosemirror-highlight";
import { createParser } from "prosemirror-highlight/lowlight";
import { keymap } from "prosemirror-keymap";
import { Fragment, Node, type MarkType, type NodeType, type ResolvedPos } from "prosemirror-model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "prosemirror-schema-list";
import { EditorState, NodeSelection, Plugin, Selection, TextSelection, type Command, type Transaction } from "prosemirror-state";
import { addRowAfter, goToNextCell, isInTable, selectedRect, tableEditing } from "prosemirror-tables";
import { canonicalLanguage, highlightSync, type GrammarName } from "./code-highlight";
import { childrenOf, joins, readDoc } from "./doc-file";
import { docSchema, isListNode, type Callout } from "./doc-schema";
import { addressLinks, enterTyped, markdownTyping, undoTyped } from "./doc-typing";

const { marks, nodes } = docSchema;
const type = (name: string): NodeType => nodes[name]!;

export type DocMark = "strong" | "em" | "strike" | "code";
export type DocList = "bullet_list" | "ordered_list" | "check_list";
export type DocStyle = "text" | "heading1" | "heading2" | "heading3" | "quote" | "callout" | "code";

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
	// A picked up item is not around the selection but in it.
	const item = depth < $from.depth ? $from.node(depth + 1) : $from.nodeAfter;
	return (item?.attrs.checked ?? null) === null ? $from.node(depth).type.name as DocList : "check_list";
}

export function currentStyle(state: EditorState): DocStyle | null {
	const { $from } = state.selection;
	const { parent } = $from;
	if (parent.type === nodes.heading) return parent.attrs.level <= 3 ? `heading${parent.attrs.level as 1 | 2 | 3}` : null;
	if (parent.type === nodes.code_block) return "code";
	if (parent.type !== nodes.paragraph) return null;
	const quote = depthOf($from, (node) => node.type === nodes.blockquote);
	if (quote < 0) return "text";
	return $from.node(quote).attrs.alert === null ? "quote" : "callout";
}

/** Commands run one after the other as one change. */
export function inOrder(...commands: Command[]): Command {
	return (state, dispatch) => {
		const { tr } = state;
		let ran = false;
		for (const command of commands) {
			// Without the plugins, so nothing but the command itself changes the document.
			const now: EditorState = EditorState.create({ doc: tr.doc, selection: tr.selection });
			command(now, (next: Transaction) => {
				ran = true;
				for (const step of next.steps) tr.step(step);
				tr.setSelection(Selection.fromJSON(tr.doc, next.selection.toJSON()));
			});
		}
		if (ran) dispatch?.(tr.scrollIntoView());
		return ran;
	};
}

/** Takes the lines out of every list around them. */
const outOfLists: Command = (state, dispatch) => {
	let depth = 0;
	for (let i = state.selection.$from.depth; i > 0; i -= 1) if (state.selection.$from.node(i).type === ITEM) depth += 1;
	return depth ? inOrder(...Array.from({ length: depth }, () => liftListItem(ITEM)))(state, dispatch) : false;
};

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

/** Makes a quote a callout of this kind, or a plain one again. */
export function calloutCommand(kind: Callout | null): Command {
	return (state, dispatch) => {
		const depth = depthOf(state.selection.$from, (node) => node.type === nodes.blockquote);
		if (depth < 0) return false;
		dispatch?.(state.tr.setNodeAttribute(state.selection.$from.before(depth), "alert", kind && `[!${kind.toUpperCase()}]`));
		return true;
	};
}

export function styleCommand(style: DocStyle): Command {
	const quote = wrapIn(type("blockquote"));
	const block = (command: Command): Command => inOrder(outOfLists, command);
	if (style === "code") return setBlockType(type("code_block"));
	return (state, dispatch) => {
		const now = currentStyle(state);
		if (style === "callout") return (now === "callout" ? unquote : now === "quote" ? calloutCommand("note") : block(inOrder(quote, calloutCommand("note"))))(state, dispatch);
		if (style === "quote") return (now === "quote" ? unquote : now === "callout" ? calloutCommand(null) : quote)(state, dispatch);
		if (style === "text") return (now === "quote" || now === "callout" ? unquote : block(setBlockType(type("paragraph"))))(state, dispatch);
		return block(setBlockType(type("heading"), { level: Number(style.at(-1)) }))(state, dispatch);
	};
}

/** Selects what is written in the block at `at`, so a command on it takes all of it. */
export const selectBlock = (at: number): Command => ({ doc, tr }, dispatch) => {
	const node = doc.nodeAt(at);
	if (!node) return false;
	dispatch?.(tr.setSelection(node.isAtom ? NodeSelection.create(doc, at) : TextSelection.between(doc.resolve(at + 1), doc.resolve(at + node.nodeSize - 1))));
	return true;
};

export const deleteBlock = (at: number): Command => ({ doc, tr }, dispatch) => {
	const node = doc.nodeAt(at);
	if (!node) return false;
	if (doc.childCount === 1 && at === 0) tr.replaceWith(0, node.nodeSize, type("paragraph").create());
	else tr.deleteRange(at, at + node.nodeSize);
	dispatch?.(tr.setSelection(Selection.near(tr.doc.resolve(Math.min(at, tr.doc.content.size)))).scrollIntoView());
	return true;
};

export const duplicateBlock = (at: number): Command => ({ doc, tr }, dispatch) => {
	const node = doc.nodeAt(at);
	if (!node) return false;
	const after = at + node.nodeSize;
	// Made anew: the file tells blocks apart by the nodes themselves.
	tr.insert(after, Node.fromJSON(docSchema, node.toJSON()));
	dispatch?.(tr.setSelection(Selection.near(tr.doc.resolve(after + 1))).scrollIntoView());
	return true;
};

/** Starts a new line below the block at `at`, with the menu of blocks open; the block itself when that is an empty line. */
export const addBelow = (at: number): Command => ({ doc, tr }, dispatch) => {
	const node = doc.nodeAt(at);
	if (!node) return false;
	const empty = node.type === nodes.paragraph && !node.content.size;
	const item = node.type === ITEM;
	const start = empty ? at : at + node.nodeSize;
	if (!empty) tr.insert(start, item ? ITEM.create({ checked: node.attrs.checked === null ? null : false }, type("paragraph").create()) : type("paragraph").create());
	const line = start + (item ? 2 : 1);
	tr.setSelection(TextSelection.create(tr.doc, line)).insertText("/", line);
	dispatch?.(triggerAutocomplete(tr).scrollIntoView());
	return true;
};

/** Puts a block after the one the selection is in, or in its place when that is an empty line. A rule gets a line to go on in. */
export function insertBlock(node: Node): Command {
	return (state, dispatch) => {
		const { $from, $to } = state.selection;
		const line = $from.depth === 1 && $from.parent.type === nodes.paragraph && !$from.parent.childCount;
		const from = line ? $from.before(1) : $to.depth ? $to.after(1) : $to.pos;
		const rule = node.type === nodes.horizontal_rule;
		if (dispatch) {
			const tr = state.tr.replaceWith(from, line ? $from.after(1) : from, rule ? [node, type("paragraph").create()] : node);
			const inside = Selection.findFrom(tr.doc.resolve(from + 1), 1, true);
			const end = from + node.nodeSize + (rule ? 2 : 0);
			const found = (node.isAtom && !rule) || !inside || inside.from > end ? NodeSelection.create(tr.doc, from) : inside;
			dispatch(tr.setSelection(found).scrollIntoView());
		}
		return true;
	};
}

/** Where `part` is now, or -1: the node itself, for another may read the same. Made anew, only one still at `place` with no other like it. */
export function placeOfPart(doc: Node, part: Node | null, place?: number): number {
	const equal: number[] = [];
	let same = -1;
	if (part) doc.descendants((node, pos) => {
		if (node === part) {
			if (same < 0 || same !== place) same = pos;
		} else if (node.eq(part)) equal.push(pos);
	});
	return same < 0 && equal.length === 1 && equal[0] === place ? place : same;
}

/** Puts what `markdown` says in place of the part at `at`, or in a new block when there is none. */
export function writePart(part: Node | null, markdown: string): Command {
	return (state, dispatch) => {
		const read = readDoc(markdown);
		if (!read?.nodes.length) return false;
		const inline = part?.isInline && read.nodes.length === 1 && read.nodes[0]!.inlineContent ? read.nodes[0]!.content : null;
		if (part?.isInline && !inline) return false;
		const made = (inline ?? Fragment.from(read.nodes)).toJSON() as object[];
		const around = inline ? part!.marks : [];
		const content = made.map((each) => Node.fromJSON(docSchema, each)).map((node) => node.mark(around.reduce((set, mark) => mark.addToSet(set), node.marks)));
		const at = placeOfPart(state.doc, part);
		if (part && at < 0) return false;
		if (at < 0) return insertBlock(content[0]!)(state, dispatch);
		dispatch?.(state.tr.replaceWith(at, at + part!.nodeSize, content).scrollIntoView());
		return true;
	};
}

export function insertImage(image: { src: string; alt: string; title?: string | null }, part: Node | null): Command {
	return (state, dispatch) => {
		const node = type("image").create(image, null, part?.marks);
		const at = placeOfPart(state.doc, part);
		if (part && at < 0) return false;
		if (at < 0 && !state.selection.$from.parent.inlineContent) return insertBlock(type("paragraph").create(null, node))(state, dispatch);
		dispatch?.((at < 0 ? state.tr.replaceSelectionWith(node) : state.tr.replaceWith(at, at + part!.nodeSize, node)).scrollIntoView());
		return true;
	};
}

export const newRule = () => type("horizontal_rule").create();

export function alignColumn(align: "left" | "center" | "right"): Command {
	return (state, dispatch) => {
		if (!isInTable(state)) return false;
		const { left, map, tableStart } = selectedRect(state);
		dispatch?.(state.tr.setNodeAttribute(tableStart + map.map[left]!, "align", align));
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

/** Backspace at the start of an item takes it out of its list, a level at a time. */
const outOfList: Command = (state, dispatch) => {
	const { $cursor } = state.selection as TextSelection;
	if (!$cursor || $cursor.parentOffset || $cursor.depth < 2 || $cursor.node(-1).type !== ITEM || $cursor.index(-1)) return false;
	return liftListItem(ITEM)(state, dispatch);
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

/** Enter ends a heading: what comes after it is text, and an empty line comes before it at its start. */
const afterHeading: Command = (state, dispatch, view) => {
	const { $cursor } = state.selection as TextSelection;
	if (!$cursor || $cursor.parent.type !== nodes.heading) return false;
	const above = !$cursor.parentOffset && $cursor.parent.content.size > 0;
	const tr = state.tr.split($cursor.pos, 1, above ? undefined : [{ type: type("paragraph") }]);
	if (above) tr.setNodeMarkup($cursor.before(), type("paragraph"), null);
	dispatch?.(tr.scrollIntoView());
	// Chrome types above a first heading its caret did not leave, so the caret is put there anew.
	if (above && dispatch && view) {
		const { node, offset } = view.domAtPos(view.state.selection.from);
		const caret = view.dom.ownerDocument.getSelection();
		caret?.removeAllRanges();
		caret?.collapse(node, offset);
	}
	return true;
};

/** Enter on the second empty line at the end of code goes on below it. */
const outOfCode: Command = (state, dispatch) => {
	const { $cursor } = state.selection as TextSelection;
	if ($cursor?.parent.type !== nodes.code_block || $cursor.parentOffset !== $cursor.parent.content.size || !$cursor.parent.textContent.endsWith("\n\n")) return false;
	const tr = state.tr.delete($cursor.pos - 2, $cursor.pos);
	const after = tr.selection.$from.after();
	tr.insert(after, type("paragraph").create());
	dispatch?.(tr.setSelection(TextSelection.create(tr.doc, after + 1)).scrollIntoView());
	return true;
};

/** Down on the last line of a document that ends in something else than text goes on in a new line. */
const belowLast: Command = (state, dispatch, view) => {
	const { selection } = state;
	const { $head } = selection;
	const last = state.doc.lastChild!;
	if (last.type === nodes.paragraph || $head.depth && $head.after(1) !== state.doc.content.size) return false;
	if (selection instanceof NodeSelection ? selection.to !== state.doc.content.size : !selection.empty || !view?.endOfTextblock("down")) return false;
	if (isInTable(state) && $head.index(1) !== last.childCount - 1) return false;
	if (selection instanceof TextSelection && last.type !== nodes.table && $head.pos + $head.depth !== state.doc.content.size) return false;
	const tr = state.tr.insert(state.doc.content.size, type("paragraph").create());
	dispatch?.(tr.setSelection(Selection.atEnd(tr.doc)).scrollIntoView());
	return true;
};

/** Ticks or unticks the task the caret is in. */
const tickTask: Command = (state, dispatch) => {
	const { $from } = state.selection;
	const depth = depthOf($from, (node) => node.type === ITEM && node.attrs.checked !== null);
	if (depth < 0) return false;
	dispatch?.(state.tr.setNodeAttribute($from.before(depth), "checked", !$from.node(depth).attrs.checked));
	return true;
};

/** Tab writes a tab in code, and never leaves a list for the controls after it. */
const tabInside: Command = (state, dispatch) => {
	if (state.selection.$from.parent.type !== nodes.code_block) return depthOf(state.selection.$from, isListNode) > 0;
	dispatch?.(state.tr.insertText("\t").scrollIntoView());
	return true;
};

/** Where the block the selection is in stands among the ones it could trade places with: an item in its list, or a block of the document. */
function movable({ doc, selection }: EditorState): { from: number; to: number; parent: Node; index: number } {
	const { $from } = selection;
	if (selection instanceof NodeSelection && selection.node.isBlock) return { from: selection.from, to: selection.to, parent: $from.parent, index: $from.index() };
	const item = depthOf($from, (node) => node.type === ITEM);
	const depth = item > 0 ? item : Math.min(1, $from.depth);
	const from = depth ? $from.before(depth) : selection.from;
	const node = doc.nodeAt(from)!;
	return { from, to: from + node.nodeSize, parent: depth ? $from.node(depth - 1) : doc, index: $from.index(Math.max(0, depth - 1)) };
}

/** Trades places with the block above or below. */
export function moveCommand(by: -1 | 1): Command {
	return (state, dispatch) => {
		const { from, index, parent, to } = movable(state);
		const other = parent.maybeChild(index + by);
		if (!other) return false;
		const { anchor, head } = state.selection;
		const node = state.doc.nodeAt(from)!;
		const start = by < 0 ? from - other.nodeSize : from;
		const tr = state.tr.replaceWith(start, start + node.nodeSize + other.nodeSize, by < 0 ? [node, other] : [other, node]);
		const moved = by * other.nodeSize;
		const selection = state.selection instanceof NodeSelection ? NodeSelection.create(tr.doc, from + moved) : TextSelection.between(tr.doc.resolve(anchor + moved), tr.doc.resolve(head + moved));
		if (to > from) dispatch?.(tr.setSelection(selection).scrollIntoView());
		return true;
	};
}

/** Keeps a document one Markdown can hold: a table's first row its head, each column in line, a checkbox only before text, and lists that meet one list. */
const markdownShape = new Plugin({
	appendTransaction: (transactions, before, { doc, tr }) => {
		if (!transactions.some((each) => each.docChanged)) return null;
		const known = new Set(childrenOf(before.doc));
		const meeting: number[] = [];
		const visit = (parent: Node, start: number) => parent.forEach((child, offset, index) => {
			const at = start + offset;
			if (index && joins(parent.child(index - 1), child)) meeting.push(at);
			if (parent === doc && known.has(child)) return;
			if (child.type === ITEM && child.attrs.checked !== null) {
				const first = childrenOf(child).find((block) => block.type !== nodes.paragraph || block.childCount);
				if (first && first.type !== nodes.paragraph && first.type !== nodes.kept && !isListNode(first)) tr.setNodeAttribute(at, "checked", null);
			}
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

const plainCode = (value: string) => ({ type: "root" as const, children: [{ type: "text" as const, value }] });
const codeHighlight = createHighlightPlugin({
	languageExtractor: (node) => canonicalLanguage((node.attrs.info as string).split(/\s/)[0]),
	nodeTypes: ["code_block"],
	parser: createParser({
		highlight: (language, text) => highlightSync(text, language as GrammarName) ?? plainCode(text),
		highlightAuto: (text) => plainCode(text),
	}),
});

/** Chrome loses what is typed on an empty last line of code, or put in at once over several blocks, so that is done here. */
const textPutIn = new Plugin({
	props: {
		handleDOMEvents: {
			beforeinput: (view, event) => {
				if (event.inputType !== "insertText" || !event.data || view.composing || !view.editable) return false;
				const { selection } = view.state;
				if (selection instanceof TextSelection && selection.$from.sameParent(selection.$to) && selection.$from.parent.type !== nodes.code_block) return false;
				event.preventDefault();
				view.dispatch(view.state.tr.insertText(event.data).scrollIntoView());
				return true;
			},
		},
	},
});

/** What typing and keys do in a document. */
export function docPlugins(math: () => boolean): Plugin[] {
	return [
		markdownTyping(math),
		addressLinks,
		keymap({
			"Mod-z": undo,
			// Always handled: refused, the key would be tried again without Shift, which undoes.
			"Shift-Mod-z": chainCommands(redo, () => true),
			"Mod-y": redo,
			"Mod-b": markCommand("strong"),
			"Mod-i": markCommand("em"),
			"Mod-e": markCommand("code"),
			"Shift-Mod-x": markCommand("strike"),
			"Shift-Mod-7": listCommand("ordered_list"),
			"Shift-Mod-8": listCommand("bullet_list"),
			"Shift-Mod-9": listCommand("check_list"),
			"Mod-Alt-0": styleCommand("text"),
			"Mod-Alt-1": styleCommand("heading1"),
			"Mod-Alt-2": styleCommand("heading2"),
			"Mod-Alt-3": styleCommand("heading3"),
			"Alt-ArrowUp": moveCommand(-1),
			"Alt-ArrowDown": moveCommand(1),
			ArrowDown: belowLast,
			Backspace: chainCommands(undoTyped, plainFirst, outOfList),
			Enter: chainCommands(enterTyped, nextCellOrRow, afterHeading, outOfCode, nextItem),
			"Mod-Enter": chainCommands(tickTask, exitCode, createParagraphNear),
			"Shift-Enter": lineBreak,
			Tab: chainCommands(nextCellOrRow, sinkListItem(ITEM), tabInside),
			"Shift-Tab": chainCommands(goToNextCell(-1), liftListItem(ITEM), tabInside),
		}),
		keymap(baseKeymap),
		markdownShape,
		codeHighlight,
		textPutIn,
		tableEditing(),
		history(),
	];
}
