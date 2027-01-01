import { Fragment, Slice, type Attrs, type Node } from "prosemirror-model";
import type { Transaction } from "prosemirror-state";
import { ReplaceStep } from "prosemirror-transform";
import { childrenOf, diffLists, nodeKey, type Hunk } from "./doc-file";
import { docSchema } from "./doc-schema";

/** One change to the open document: a range replaced, or the attributes of the node at `from` set. */
type Edit = { from: number; to: number; content: Slice } | { from: number; to: number; attrs: Attrs };
/** `deep`: changes go inside a block where they can. */
type Merge = { edits: Edit[]; both: boolean; deep: boolean };

const { nodes } = docSchema;

/** Whether two changes to the same list touch the same children. Side by side, or put in at the same place, they do not. */
function collide(a: Hunk, b: Hunk): boolean {
	if (a.from === a.to) return a.from > b.from && a.from < b.to;
	if (b.from === b.to) return b.from > a.from && b.from < a.to;
	return Math.max(a.from, b.from) < Math.min(a.to, b.to);
}

function counted(keys: readonly string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
	return counts;
}

function take(counts: Map<string, number>, key: string): boolean {
	const left = counts.get(key) ?? 0;
	if (left) counts.set(key, left - 1);
	return left > 0;
}

/**
 * Puts what changed from `base` to `theirs` into `mine`, whose first child is
 * at `start`. Where both changed the same child, the change goes inside it when
 * they do not meet there; else both are kept, theirs first. False when that
 * would not hold together, such as two cells for one in a row.
 */
function mergeChildren(base: readonly Node[], mine: readonly Node[], start: number, theirs: readonly Node[], merge: Merge, fixed: boolean): boolean {
	const baseKeys = base.map(nodeKey);
	const mineKeys = mine.map(nodeKey);
	const theirKeys = theirs.map(nodeKey);
	const mineHunks = diffLists(baseKeys, mineKeys);
	const unmatched = new Map(mineHunks.map((hunk) => [hunk, counted(mineKeys.slice(hunk.start, hunk.end))]));
	const positions = [start];
	for (const node of mine) positions.push(positions.at(-1)! + node.nodeSize);
	const mineIndex = (at: number) => mineHunks.reduce((index, hunk) => (hunk.to <= at ? index + hunk.end - hunk.start - (hunk.to - hunk.from) : index), at);
	const closed = (content: readonly Node[]) => new Slice(Fragment.from(content), 0, 0);
	const alike = (hunk: Hunk) => mineHunks.some((each) => each.from === hunk.from && each.to === hunk.to && each.end - each.start === hunk.end - hunk.start
		&& mineKeys.slice(each.start, each.end).every((key, i) => key === theirKeys[hunk.start + i]));

	for (const hunk of diffLists(baseKeys, theirKeys)) {
		if (alike(hunk)) continue;
		const rivals = mineHunks.filter((each) => collide(hunk, each));
		const single = hunk.to - hunk.from === 1 && hunk.end - hunk.start === 1;
		const rival = rivals[0];
		if (single && (!rival || (rivals.length === 1 && rival.to - rival.from === 1 && rival.end - rival.start === 1))) {
			const index = rival ? rival.start : mineIndex(hunk.from);
			const inside: Merge = { edits: [], both: false, deep: merge.deep };
			if (merge.deep && mergeNode(base[hunk.from]!, mine[index]!, positions[index]!, theirs[hunk.start]!, inside)) {
				merge.edits.push(...inside.edits);
				merge.both ||= inside.both;
				continue;
			}
		}
		if (fixed && (rival || !single)) return false;
		if (!rival) {
			const index = mineIndex(hunk.from);
			merge.edits.push({ from: positions[index]!, to: positions[index + hunk.to - hunk.from]!, content: closed(theirs.slice(hunk.start, hunk.end)) });
			continue;
		}
		// Each one known stands for one of theirs: a second that reads the same is new.
		const inBase = counted(baseKeys.slice(hunk.from, hunk.to));
		const added = theirs.slice(hunk.start, hunk.end).filter((_node, i) => {
			const key = theirKeys[hunk.start + i]!;
			const old = take(inBase, key);
			return !rivals.some((each) => take(unmatched.get(each)!, key)) && !old;
		});
		for (let at = hunk.from; at < hunk.to; at += 1) {
			if (rivals.some((each) => at >= each.from && at < each.to)) continue;
			const index = mineIndex(at);
			merge.edits.push({ from: positions[index]!, to: positions[index + 1]!, content: Slice.empty });
		}
		if (!added.length) continue;
		const at = positions[rival.from <= hunk.from ? rival.start : mineIndex(hunk.from)]!;
		merge.edits.push({ from: at, to: at, content: closed(added) });
		merge.both ||= rivals.some((each) => each.end > each.start);
	}
	return true;
}

/** The one stretch of `a` that differs in `b`. */
function changed(a: Fragment, b: Fragment): { start: number; endA: number; endB: number } | null {
	const start = a.findDiffStart(b);
	const end = a.findDiffEnd(b);
	if (start === null || !end) return null;
	const overlap = Math.max(0, start - Math.min(end.a, end.b));
	return { start, endA: end.a + overlap, endB: end.b + overlap };
}

const sameAttrs = (a: Node, b: Node) => a.hasMarkup(b.type, b.attrs);

function mergeNode(base: Node, mine: Node, at: number, theirs: Node, merge: Merge): boolean {
	if (base.type !== mine.type || base.type !== theirs.type || base.isLeaf) return false;
	if (!sameAttrs(base, theirs) && !sameAttrs(mine, theirs)) {
		if (!sameAttrs(base, mine)) return false;
		merge.edits.push({ from: at, to: at, attrs: theirs.attrs });
	}
	if (!base.inlineContent) return mergeChildren(childrenOf(base), childrenOf(mine), at + 1, childrenOf(theirs), merge, base.type === nodes.table_row);
	const change = changed(base.content, theirs.content);
	if (!change) return true;
	const own = changed(base.content, mine.content);
	let shift = 0;
	if (own && change.start > own.endA) shift = own.endB - own.endA;
	else if (own && change.endA >= own.start) return false;
	const from = at + 1 + change.start + shift;
	merge.edits.push({ from, to: from + change.endA - change.start, content: new Slice(theirs.content.cut(change.start, change.endB), 0, 0) });
	return true;
}

function apply(tr: Transaction, edits: readonly Edit[]): void {
	// From the end, so a change moves no later one's place; what goes in at a place comes after what is taken out there.
	const ordered = edits.map((edit, turn) => ({ edit, turn })).sort((a, b) => b.edit.from - a.edit.from || b.edit.to - a.edit.to || b.turn - a.turn);
	for (const { edit } of ordered) {
		if ("attrs" in edit) tr.setNodeMarkup(edit.from, null, edit.attrs);
		else if (edit.from !== edit.to || edit.content.size) tr.step(new ReplaceStep(edit.from, edit.to, edit.content));
	}
	tr.doc.check();
}

/**
 * Puts a newer version of the file into the open document: the blocks that
 * changed there since `base`, and nothing the person changed. `both` says the
 * same words were changed on both sides, so both versions are in the document.
 * `start` makes a transaction on the open document. Null when it cannot be done.
 */
export function mergeDoc(start: () => Transaction, base: readonly Node[], theirs: readonly Node[]): { tr: Transaction; both: boolean } | null {
	for (const deep of [true, false]) {
		const tr = start();
		const merge: Merge = { edits: [], both: false, deep };
		const mine = childrenOf(tr.doc);
		try {
			if (!mergeChildren(base, mine, 0, theirs, merge, false)) continue;
			apply(tr, merge.edits);
			return { tr, both: merge.both };
		} catch (error) {
			if (!(error instanceof RangeError) && !(error instanceof Error && error.name === "TransformError")) throw error;
		}
	}
	return null;
}
