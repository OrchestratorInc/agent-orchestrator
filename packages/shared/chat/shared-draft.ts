/** Stands for a pasted part in the draft others read (SessionDraftInput.text); readers draw it as "Pasted text". */
export const PASTED_MARK = "\uFFFC";

const PASTES_KEPT = 20;
const MIN_REPASTE_CHARS = 3;
const LARGE_INSERT_CHARS = 40;

type Range = readonly [start: number, end: number];

/** A draft with the parts others must not read, and the pastes seen so far (an undo puts one back). */
export interface SharedDraft {
	text: string;
	pasted: readonly Range[];
	pastes: readonly string[];
	/** How many of the newest pastes the text has not shown yet. */
	fresh?: number;
}

export const EMPTY_SHARED_DRAFT: SharedDraft = { text: "", pasted: [], pastes: [] };

export function rememberPaste(draft: SharedDraft, pasted: string): SharedDraft {
	const text = pasted.replaceAll("\r\n", "\n");
	return text === "" ? draft : { ...draft, pastes: [...draft.pastes, text].slice(-PASTES_KEPT), fresh: Math.min((draft.fresh ?? 0) + 1, PASTES_KEPT) };
}

/** Keeps what an edited paste had become when text is deleted from it: an undo can put exactly that back. */
function rememberCut(draft: SharedDraft, start: number, end: number): readonly string[] {
	if (start === end) return draft.pastes;
	const cut = draft.pasted.filter(([from, to]) => from < end && to > start).map(([from, to]) => draft.text.slice(from, to));
	const unknown = cut.filter((text) => !draft.pastes.some((paste) => paste.includes(text)));
	return unknown.length === 0 ? draft.pastes : [...draft.pastes, ...unknown].slice(-PASTES_KEPT);
}

/** Where an insert of several characters (an undo, a restored draft) brought back a paste, whole or in part. */
function broughtBack(text: string, start: number, end: number, pastes: readonly string[]): Range[] {
	if (end - start < MIN_REPASTE_CHARS) return [];
	return pastes.flatMap((paste) => {
		const core = paste.trim();
		const found: Range[] = [];
		if (core.length < MIN_REPASTE_CHARS) return found;
		for (let at = text.indexOf(core, Math.max(0, start - core.length + 1)); at >= 0 && at < end; at = text.indexOf(core, at + 1)) {
			found.push([Math.min(at, start), Math.max(at + core.length, end)]);
		}
		return found;
	});
}

/**
 * Where a paste that just happened stands. Over similar text it changes only a
 * few characters, so it is looked for around them; one the composer rewrote
 * hides everything it can have reached.
 */
function justPasted(text: string, start: number, end: number, pastes: readonly string[]): Range[] {
	return pastes.flatMap((paste) => {
		const core = paste.trim();
		const found: Range[] = [];
		if (core === "") return found;
		for (let at = text.indexOf(core, Math.max(0, start - core.length)); at >= 0 && at <= end; at = text.indexOf(core, at + 1)) {
			found.push([at, at + core.length]);
		}
		return found.length > 0 ? found : [[Math.max(0, end - paste.length), Math.min(text.length, start + paste.length)]];
	});
}

function fromPaste(inserted: string, pastes: readonly string[], largeInsert: number): boolean {
	if (inserted.length >= largeInsert) return true;
	const core = inserted.trim();
	return pastes.some((paste) => inserted === paste || core === paste.trim() || (core.length >= MIN_REPASTE_CHARS && paste.includes(core)));
}

/**
 * The draft after one edit, with its pasted parts still marked. The edit is
 * the difference between the two texts; one that touches a pasted part joins
 * it, so a piece of a paste is never shown because someone edited inside it.
 * An insert of largeInsert characters or more counts as pasted by itself: a
 * phone's field never says that a paste happened.
 */
export function editSharedDraft(draft: SharedDraft, text: string, largeInsert = LARGE_INSERT_CHARS): SharedDraft {
	const before = draft.text;
	if (text === before) return draft;
	const limit = Math.min(before.length, text.length);
	let start = 0;
	while (start < limit && before[start] === text[start]) start += 1;
	let tail = 0;
	while (tail < limit - start && before[before.length - 1 - tail] === text[text.length - 1 - tail]) tail += 1;
	const oldEnd = before.length - tail;
	const newEnd = text.length - tail;
	const shift = newEnd - oldEnd;
	const pastes = rememberCut(draft, start, oldEnd);
	const pasted: Range[] = [
		...broughtBack(text, start, newEnd, pastes),
		...(draft.fresh ? justPasted(text, start, newEnd, draft.pastes.slice(-draft.fresh)) : []),
	];
	for (const [from, to] of draft.pasted) {
		if (to <= start) pasted.push([from, to]);
		else if (from >= oldEnd) pasted.push([from + shift, to + shift]);
		else pasted.push([Math.min(from, start), Math.max(to, oldEnd) + shift]);
	}
	if (fromPaste(text.slice(start, newEnd), pastes, largeInsert)) pasted.push([start, newEnd]);
	const merged: Range[] = [];
	for (const range of pasted.filter(([from, to]) => to > from).sort((left, right) => left[0] - right[0])) {
		const last = merged.at(-1);
		if (last && range[0] <= last[1]) merged[merged.length - 1] = [last[0], Math.max(last[1], range[1])];
		else merged.push(range);
	}
	return { text, pasted: merged, pastes };
}

/** What others may read of the draft, with the caret's place in it. */
export function readableDraft(draft: SharedDraft, caret: number): { text: string; cursor: number } {
	let text = "";
	let cursor: number | undefined;
	let at = 0;
	const plain = (to: number) => {
		if (cursor === undefined && caret <= to) cursor = text.length + Math.max(caret - at, 0);
		text += draft.text.slice(at, to).replaceAll(PASTED_MARK, " ");
	};
	for (const [from, to] of draft.pasted) {
		plain(from);
		text += PASTED_MARK;
		if (cursor === undefined && caret <= to) cursor = text.length;
		at = to;
	}
	plain(draft.text.length);
	return { text, cursor: cursor ?? text.length };
}
