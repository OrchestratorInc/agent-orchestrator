import { sameJson } from "../keepUnchanged";
import { joinedDeliveries, reuseUnchangedRows, withLivePage, type ConversationPage } from "./snapshot";
import type { ConversationItem, ConversationTurn } from "./types";
import { toSnapshot, type WireSnapshot, type WireTurn } from "./wire";

/**
 * Pushed chat rows: an event stream that names the chats it has open gets their
 * changed rows down the stream instead of a notice to read the conversation
 * again. The daemon's backend/internal/httpd/chat_rows.go is the protocol's
 * source of truth; the desktop renderer's applyConversationRows is the client
 * this follows.
 */

/** The first frame of a stream that pushes rows: the chats it accepted. */
export type ChatRowsReady = { v: number; sessions: string[]; pageSize?: number; outputLimit?: number };

/** One chat's change on a stream that pushes rows. */
export type ConversationRowsFrame = {
	v: number;
	sessionId: string;
	mode: "sync" | "rows" | "page" | "error";
	/** The floor: the frame speaks for every row above it. */
	from?: number;
	/** The oldest sequence on the page a sync was read from. */
	oldest?: number;
	/** Changed page fields, spelled as the conversation page spells them. */
	set?: Record<string, unknown>;
	unset?: string[];
	messages?: NonNullable<WireSnapshot["messages"]>;
	activities?: NonNullable<WireSnapshot["activities"]>;
	turns?: WireTurn[];
	removed?: { messages?: string[]; activities?: string[]; turns?: string[] };
	rowsDigest?: string;
	page?: WireSnapshot;
	reason?: string;
	code?: string;
};

/** The page fields the frames so far described for one chat, as the wire spells them. */
export type ConversationRowsEnvelope = Record<string, unknown>;

/** Fields that describe which rows a read covered, not the chat: each page keeps its own. */
/** Page frames that only add rows; older loaded pages still hold the history. */
const PAGE_KEEPS_OLDER_PAGES = new Set(["plan", "too_large"]);

const ROWS_PAGE_SHAPE = new Set(["messages", "activities", "turns", "oldestSequence", "hasMoreBefore", "afterSequence"]);

let utf8: TextEncoder | undefined;

/** FNV-1a 64 of the UTF-8 bytes of `text`, as 16 lowercase hex digits, in two 32-bit halves. */
export function fnv1a64Hex(text: string): string {
	let hi = 0xcbf29ce4;
	let lo = 0x84222325;
	for (const byte of (utf8 ??= new TextEncoder()).encode(text)) {
		lo = (lo ^ byte) >>> 0;
		// The prime is 2^40 + 0x1b3: lo * 2^40 lands in the high half as lo << 8.
		// Every partial stays below 2^53, so plain numbers hold it exactly.
		const low = lo * 0x1b3;
		const high = hi * 0x1b3 + Math.floor(low / 2 ** 32) + ((lo << 8) >>> 0);
		hi = high >>> 0;
		lo = low >>> 0;
	}
	return hi.toString(16).padStart(8, "0") + lo.toString(16).padStart(8, "0");
}

/**
 * The daemon's digest of a chat's rows above `from`: their count, then FNV-1a 64
 * of `id:sequence:revision;` for each message and activity in sequence order.
 */
export function conversationRowsDigest(pages: readonly ConversationPage[], from: number): string {
	const rows = new Map<string, { id: string; sequence: number; revision: number }>();
	// The live page's copy of a row wins, as it does when the pages are merged.
	for (let index = pages.length - 1; index >= 0; index -= 1) {
		for (const item of pages[index]!.items) if (item.sequence > from) rows.set(itemKey(item), item);
		for (const row of pages[index]!.hiddenRows ?? []) if (row.sequence > from) rows.set(`activity:${row.id}`, row);
	}
	const sorted = [...rows.values()].sort((a, b) => a.sequence - b.sequence);
	return `${sorted.length}-${fnv1a64Hex(sorted.map((item) => `${item.id}:${item.sequence}:${item.revision};`).join(""))}`;
}

/**
 * Rows above this sequence can still change: the newest turn with rows (an undo
 * always takes it back), every open turn, and every unsettled activity. The
 * daemon's floor follows the same rule (the desktop's remoteConversationFloor).
 */
export function conversationRowsFloor(page: ConversationPage): number {
	if (page.items.length === 0) return 0;
	const live = liveConversationTurns(page);
	let floor = page.latestSequence;
	for (const item of page.items) {
		const unsettled = item.kind === "activity" && (item.status === "running" || item.status === "pending");
		if (unsettled || (item.turnId && live.has(item.turnId))) floor = Math.min(floor, item.sequence - 1);
	}
	return floor;
}

/** The open turns and the newest turn: the ones a sync always names. */
function liveConversationTurns(page: ConversationPage): Set<string> {
	const live = new Set(page.turns.filter((turn) => turn.state === "queued" || turn.state === "running").map((turn) => turn.id));
	let newest: string | undefined;
	for (let index = page.items.length - 1; index >= 0 && !newest; index -= 1) newest = page.items[index]!.turnId || undefined;
	if (newest) live.add(newest);
	return live;
}

/**
 * The page fields a chat's frames describe once `frame` is taken, or undefined
 * when there is nothing to build on: the daemon stopped following the chat, or
 * a rows frame came with no sync before it.
 */
export function nextRowsEnvelope(prior: ConversationRowsEnvelope | undefined, frame: ConversationRowsFrame): ConversationRowsEnvelope | undefined {
	if (frame.mode === "error") return undefined;
	if (frame.mode === "page") {
		if (!frame.page) return undefined;
		const envelope: ConversationRowsEnvelope = {};
		for (const [field, value] of Object.entries(frame.page)) if (!ROWS_PAGE_SHAPE.has(field)) envelope[field] = value;
		return envelope;
	}
	if (frame.mode === "rows" && !prior) return undefined;
	const envelope: ConversationRowsEnvelope = frame.mode === "sync" ? { ...frame.set } : { ...prior, ...frame.set };
	for (const field of frame.unset ?? []) delete envelope[field];
	return envelope;
}

export type ConversationRowsApplied = {
	/** The pages with the frame applied; undefined when they are unchanged. */
	pages?: ConversationPage[];
	/** The frame could not be applied safely (or not wholly): read the chat as a notice would. */
	reread: boolean;
};

/**
 * Applies a chat_rows frame to a chat's loaded pages (the live page first).
 * `prior` is the page fields the frames before it described. Anything it cannot
 * apply safely (no page fields to build on, another conversation or branch, a
 * held page that may be stale below the frame's floor, rows that do not match
 * the frame's digest, or the daemon no longer following the chat) asks for a
 * read instead. A chat with nothing loaded takes nothing: its own read loads it.
 */
export function applyConversationRows(
	pages: readonly ConversationPage[],
	frame: ConversationRowsFrame,
	prior: ConversationRowsEnvelope | undefined,
): ConversationRowsApplied {
	const live = pages[0];
	if (frame.mode === "error" || (frame.mode === "page" && !frame.page)) return { reread: true };
	if (frame.mode === "page") {
		if (!live) return { reread: false };
		if (PAGE_KEEPS_OLDER_PAGES.has(frame.reason ?? "")) {
			const kept = withLivePage([...pages], toSnapshot(frame.page!));
			return { pages: kept.length === pages.length && kept.every((page, index) => page === pages[index]) ? undefined : kept, reread: false };
		}
		// The whole live page, in place of everything held: the rows below it may
		// belong to another history. Rows that did not change keep their objects.
		const page = reuseUnchangedRows([...pages], toSnapshot(frame.page!));
		return { pages: page === live && pages.length === 1 ? undefined : [page], reread: false };
	}
	const envelope = nextRowsEnvelope(prior, frame);
	if (!envelope) return { reread: Boolean(live) };
	if (!live) return { reread: false };
	const from = frame.from ?? 0;
	const incoming = toSnapshot({ ...envelope, messages: frame.messages ?? [], activities: frame.activities ?? [], turns: frame.turns ?? [] } as WireSnapshot);
	if (
		incoming.conversationId !== live.conversationId ||
		incoming.activeBranchId !== live.activeBranchId ||
		incoming.compactedAt !== live.compactedAt ||
		incoming.nativeForkAvailableAfterSequence !== live.nativeForkAvailableAfterSequence
	) {
		// The rows held below the floor belong to another history.
		return { reread: true };
	}
	// A sync names every open turn and the newest one; a held one it leaves out was removed or changed unseen.
	if (frame.mode === "sync" && [...liveConversationTurns(live)].some((turnId) => !incoming.turns.some((turn) => turn.id === turnId))) return { reread: true };
	// Rows between the held floor and the frame's may have changed unseen, unless
	// they are older than the page the sync was read from, which a read would not cover either.
	const stale = frame.mode === "sync" && conversationRowsFloor(live) < from && !(frame.oldest !== undefined && from < frame.oldest);
	const rows = new Map(incoming.items.map((item) => [itemKey(item), item]));
	const turns = new Map(incoming.turns.map((turn) => [turn.id, turn]));
	// A row the chat stopped showing leaves the pages it was shown on.
	const removedRows = new Set([
		...(frame.removed?.messages ?? []).map((id) => `message:${id}`),
		...(frame.removed?.activities ?? []).map((id) => `activity:${id}`),
		...(incoming.hiddenRows ?? []).map((row) => `activity:${row.id}`),
	]);
	const removedTurns = new Set(frame.removed?.turns ?? []);
	// A sync names every row above its floor, unless the daemon left them out
	// because the stream said it already held them (then the digest checks it).
	const dropAbove = frame.mode === "sync" && (frame.messages !== undefined || frame.activities !== undefined) ? from : Infinity;
	const placed = new Set<string>();
	const next = pages.map((page) => patchPage(page, rows, turns, removedRows, removedTurns, dropAbove, placed));
	const patched = next[0]!;
	let items = patched.items;
	const added = incoming.items.filter((item) => !placed.has(itemKey(item)));
	if (added.length) {
		items = [...items, ...added];
		if (items.some((item, index) => index > 0 && items[index - 1]!.sequence > item.sequence)) items.sort((a, b) => a.sequence - b.sequence);
	}
	let liveTurns = patched.turns;
	const addedTurns = incoming.turns.filter((turn) => !placed.has(`turn:${turn.id}`));
	if (addedTurns.length) {
		liveTurns = [...liveTurns, ...addedTurns];
		if (liveTurns.some((turn, index) => index > 0 && liveTurns[index - 1]!.requestedAt.localeCompare(turn.requestedAt) > 0)) {
			liveTurns.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
		}
	}
	const hiddenRows = [
		...(live.hiddenRows ?? []).filter((row) => !rows.has(`activity:${row.id}`) && !removedRows.has(`activity:${row.id}`) && row.sequence <= dropAbove),
		...(incoming.hiddenRows ?? []),
	];
	// The daemon links only the deliveries its tail reads, so the held page's links stay.
	const page: ConversationPage = { ...incoming, items, turns: liveTurns, oldestSequence: live.oldestSequence, hasMoreBefore: live.hasMoreBefore, ...joinedDeliveries([live, incoming]) };
	if (hiddenRows.length) page.hiddenRows = hiddenRows;
	else delete page.hiddenRows;
	// Page fields that did not change keep the held objects, so their readers do not re-render.
	const fields = page as unknown as Record<string, unknown>;
	const held = live as unknown as Record<string, unknown>;
	let changed = items !== live.items || liveTurns !== live.turns || Object.keys(held).length !== Object.keys(fields).length;
	for (const field of Object.keys(fields)) {
		if (field === "items" || field === "turns") continue;
		if (sameJson(held[field], fields[field])) fields[field] = held[field];
		else changed = true;
	}
	next[0] = changed ? page : live;
	const unchanged = next.every((candidate, index) => candidate === pages[index]);
	const result = unchanged ? undefined : next;
	if (frame.rowsDigest && conversationRowsDigest(next, from) !== frame.rowsDigest) return { pages: result, reread: true };
	return { pages: result, reread: stale };
}

/**
 * One loaded page with a frame's rows: the rows and turns it holds replaced
 * (keeping the held object when nothing in it changed), removed ones dropped
 * and, for a sync that carries rows, every row above `dropAbove` the frame left
 * out. Marks what it placed, and answers the page itself when nothing changed.
 */
function patchPage(
	page: ConversationPage,
	rows: Map<string, ConversationItem>,
	turns: Map<string, ConversationTurn>,
	removedRows: Set<string>,
	removedTurns: Set<string>,
	dropAbove: number,
	placed: Set<string>,
): ConversationPage {
	let itemsChanged = false;
	const items: ConversationItem[] = [];
	for (const item of page.items) {
		const key = itemKey(item);
		const next = rows.get(key);
		if (next) {
			placed.add(key);
			const kept = sameJson(item, next) ? item : next;
			if (kept !== item) itemsChanged = true;
			items.push(kept);
		} else if (removedRows.has(key) || item.sequence > dropAbove) {
			itemsChanged = true;
		} else {
			items.push(item);
		}
	}
	let turnsChanged = false;
	const keptTurns: ConversationTurn[] = [];
	for (const turn of page.turns) {
		const next = turns.get(turn.id);
		if (next) {
			placed.add(`turn:${turn.id}`);
			const kept = sameJson(turn, next) ? turn : next;
			if (kept !== turn) turnsChanged = true;
			keptTurns.push(kept);
		} else if (removedTurns.has(turn.id)) {
			turnsChanged = true;
		} else {
			keptTurns.push(turn);
		}
	}
	if (!itemsChanged && !turnsChanged) return page;
	return { ...page, items: itemsChanged ? items : page.items, turns: turnsChanged ? keptTurns : page.turns };
}

function itemKey(item: ConversationItem): string {
	return `${item.kind}:${item.id}`;
}
