import type { NativeScrollEvent } from "react-native";
import { queueHeldByFailure, type ConversationItem, type ConversationSnapshot } from "./types";

export type ScrollPosition = { height: number; offset: number };
type ScrollMetrics = Pick<NativeScrollEvent, "contentOffset" | "contentSize" | "layoutMeasurement">;

/** How close to the end, in points, still counts as reading the newest message. */
export const TAIL_SLOP = 120;

/**
 * How close to the end a scroll must come to rest for the list to follow new
 * output again. Tighter than `TAIL_SLOP`: a short flick up to start reading
 * lets go inside a thumb's slop, and reading that as "at the end" pulled the
 * person back down with the next output.
 */
export const RESUME_SLOP = 48;

/**
 * Whether the list is scrolled to (or within a thumb's slop of) its newest
 * message. `inset` is room the list has made below its content (the keyboard's).
 */
export function atTail({ contentOffset, contentSize, layoutMeasurement }: ScrollMetrics, inset = 0, slop = TAIL_SLOP): boolean {
	return contentSize.height - layoutMeasurement.height + inset - contentOffset.y < slop;
}

/**
 * How many screens from the top of what is loaded the timeline starts loading
 * earlier history, so a person scrolling up meets it already there. A page
 * takes a moment to come from the machine, and a fast fling crosses a screen
 * in a fraction of one: at one screen, scrolling up at a steady pace reached
 * "Loading history" at nearly every page.
 */
export const OLDER_PRELOAD_SCREENS = 4;

/**
 * Whether the list has come close enough to the oldest loaded message to load
 * earlier history: within `OLDER_PRELOAD_SCREENS` of the top. The offset can
 * be negative under iOS's clear header, which only brings the top nearer.
 */
export function nearsOlderHistory(offset: number, viewport: number): boolean {
	return viewport > 0 && offset < viewport * OLDER_PRELOAD_SCREENS;
}

/**
 * Where the list was when an older page landed, and when: the content heights
 * the last scroll event and the content itself reported (the content can
 * resize after the last scroll event), and the last offset.
 */
export type OlderLanding = { heights: readonly number[]; offset: number; at: number; segmentHeight?: number };

/**
 * How long after an older page lands a scroll event that still reports the
 * content height from before counts as sent before its rows mounted.
 */
export const OLDER_LANDING_STALE_MS = 500;

/**
 * Whether a scroll event was sent before an older page's rows mounted. Its
 * offset is from before the list held its place below them: still near the
 * top, it would ask for the next page while the reader is a whole page away.
 * Once the rows mount, the list moves the offset down by their height, so an
 * event that has not moved a screen below the last offset is from before. So
 * is one reporting a height from before the landing, should a fast fling have
 * carried the old offset far up first: compared within a point, since Android
 * lays out in whole pixels and reports in points. Rows still measuring can
 * resize the content either side of the landing, so the offset decides first.
 */
export function beforeOlderRowsMounted(landing: OlderLanding | undefined, event: ScrollPosition, viewport: number, now: number): boolean {
	if (landing === undefined || now - landing.at >= OLDER_LANDING_STALE_MS) return false;
	return event.offset < landing.offset + viewport || landing.heights.some((before) => Math.abs(event.height - before) <= 1);
}

export function scrollingThroughFold(landing: OlderLanding, previous: ScrollPosition | undefined, current: ScrollPosition, height: number, viewport: number): boolean {
	if (!landing.segmentHeight || !previous || current.offset >= viewport || current.offset >= previous.offset) return false;
	const added = current.height - Math.max(...landing.heights);
	return added > 1 && added < viewport && Math.abs(added - landing.segmentHeight) <= 1
		&& Math.abs(current.height - previous.height) <= 1 && Math.abs(current.height - height) <= 1;
}

/**
 * Where a drag that let go before an older page's rows mounted is once that
 * page's stale window ends, when no scroll event has come since: its offset,
 * moved down by however much the content grew after the event, as the list
 * holds its place below rows that mount above. An event that already counted
 * the rows stays where it was, so a release at the top still loads the next
 * page; one from before them is now a page below, and does not.
 */
export function releaseAfterLanding(event: ScrollPosition, contentHeight: number): number {
	return event.offset + Math.max(0, contentHeight - event.height);
}

/** Where a person's drag let go, and whether that was at the newest message. */
export type Release = { offset: number; atEnd: boolean };

/**
 * Whether a person's scroll that came to rest leaves the list following new
 * output. Android reports momentum after every touch-up, even a still one, and
 * ends it a few frames later. Output that arrives in between moves the end, not
 * the reader, so a list that has not moved since the release keeps the
 * release's verdict. A list that moved, by a fling or by scroll anchoring for
 * content above, is measured where it rests.
 */
export function followsAfterRest(release: Release | undefined, offset: number, atEndNow: boolean): boolean {
	return release !== undefined && Math.abs(offset - release.offset) < 1 ? release.atEnd : atEndNow;
}

/** iOS ends every instant scrollTo with a momentum end; one after the jump forgot the release is the jump's. */
export function personSettles(dragging: boolean, released: boolean, release: Release | undefined): boolean {
	return dragging && (released || release !== undefined);
}

const ANCHOR_FIRST_VISIBLE = { minIndexForVisible: 0 } as const;

/**
 * What the list holds in place when content off screen resizes (its
 * `maintainVisibleContentPosition`): the first row in view, except on iOS while
 * the chat opens, hidden, where every size change scrolls it to the end anyway.
 *
 * React Native's iOS anchor is the first view in sight, and that can be the
 * list's spacer for rows not drawn yet. A long chat opening scrolls to its end
 * before the newest rows are drawn, so it landed in the spacer below the tall
 * replies, and was carried back up by the spacer's offset as they were drawn.
 *
 * Once open it holds even while the list follows the newest message: a flick
 * let go near the end still follows as it coasts away, and an older page
 * landing then threw the reader up the conversation by that page's height.
 */
export function visibleContentAnchor(platform: string, opened: boolean): typeof ANCHOR_FIRST_VISIBLE | undefined {
	return platform === "ios" && !opened ? undefined : ANCHOR_FIRST_VISIBLE;
}

/**
 * The row the timeline opens on: the start of the newest `window` rows. The list
 * draws those first and scrolls to them, rather than drawing the oldest rows and
 * then jumping to an end it has not drawn yet, which showed an empty list while
 * the newest turns caught up.
 */
export function openingRow(count: number, window: number): number {
	return Math.max(0, count - window);
}

/** How quickly a follow glide closes on the end: the gap left decays with this time constant. */
export const GLIDE_TAU_MS = 140;
/** The fastest a glide moves, in points per millisecond, so a long one starts gently. */
export const GLIDE_MAX_SPEED = 3;
/** How long a glide at the end of the content waits for more: JS can hear of a new line before iOS draws it. */
export const GLIDE_WAIT_MS = 250;
/** The slowest, so its last few points do not crawl. */
const GLIDE_MIN_SPEED = 0.2;

/**
 * One frame of a follow glide from `from` toward `to` (see useFollowGlide).
 * Further than `reach` away, it first jumps to within `reach` of `to`: no
 * glide covers more than a screen. Returns `to` once there.
 */
export function glideStep(from: number, to: number, elapsedMs: number, reach = 0): number {
	"worklet";
	let start = from;
	if (reach > 0 && Math.abs(to - start) > reach) start = to - Math.sign(to - start) * reach;
	const gap = to - start;
	if (Math.abs(gap) < 0.5) return to;
	const elapsed = Math.min(Math.max(elapsedMs, 1), 48);
	const eased = Math.abs(gap) * (1 - Math.exp(-elapsed / GLIDE_TAU_MS));
	const distance = Math.min(Math.max(eased, GLIDE_MIN_SPEED * elapsed), GLIDE_MAX_SPEED * elapsed, Math.abs(gap));
	return start + Math.sign(gap) * distance;
}

/**
 * Where a list rests at the end of content `height` tall: `shown` is how much of
 * it fits on screen, and `top` where the list rests when all of it fits. A glide
 * works this out again as iOS moves the list to hold its place (see
 * `visibleContentAnchor`), which JS can hear of before or after.
 */
export function contentEnd(height: number, shown: number, top: number): number {
	"worklet";
	return Math.max(height - shown, top);
}

/**
 * Where a glide's step to `next` may put the list, `end` being the end of the
 * content as it is now. JS can ask for an end the content has since shrunk
 * from, and stepping there drew nothing at all until JS corrected it. A list
 * already past the end still glides back to it.
 */
export function withinEnd(from: number, next: number, end: number): number {
	"worklet";
	return next > from ? Math.min(next, Math.max(end, from)) : next;
}

/** How soon after a shrink iOS makes its second move for it (see `heldAtEnd`). */
export const SHRINK_SETTLE_MS = 50;

/**
 * Where the list belongs after content above shrank near its end. iOS pulls a
 * list left past its end back `pulled` points, then also moves it by all that
 * shrank to hold the first row in view, so the text dropped by `pulled`. The
 * height is rounded, so a list within a point of its end is at it.
 */
export function heldAtEnd(offset: number, pulled: number, end: number): number {
	"worklet";
	return offset < end - 1 ? Math.min(offset + pulled, end) : offset;
}

/** Where a send's new message will be found: after the newest item the conversation had. */
export function newestSequence(items: readonly { sequence: number }[]): number {
	let newest = 0;
	for (const item of items) if (item.sequence > newest) newest = item.sequence;
	return newest;
}

/**
 * The room a just-sent message's turn holds open below it, so that at the end
 * of the list the message sits at the top of what can be seen (under the
 * header and the banners) while the reply grows into the space beneath it.
 * `keyboard` is the room the keyboard takes once the send settles: none for a
 * send that closes it, else what it took when the message appeared.
 */
export function sentTurnRoom({ listHeight, keyboard, topClear, endPad, share = 1 }: { listHeight: number; keyboard: number; topClear: number; endPad: number; share?: number }): number {
	return Math.max(0, Math.round((listHeight - keyboard - topClear - endPad) * share));
}

/**
 * How much of the visible height a sent message's room takes: the message
 * rises three quarters of the way, resting a little below the top with the
 * conversation before it still in view, rather than all the way up.
 */
export const SENT_ROOM_SHARE = 0.75;

/**
 * A send under way: its message is the first human message, or the person's
 * steer, after `after` in conversation `conversationId`. With `text`, the list
 * shows the message the moment it is sent (`optimisticSentItem`) until the
 * conversation has it; a steer joins the running turn `turnId`.
 */
export type SendAnchor = {
	conversationId: string;
	after: number;
	/** When it was sent; also the send's identity, kept when the screen updates the anchor. */
	at: number;
	kind?: "send" | "steer";
	text?: string;
	turnId?: string;
	/**
	 * The send's idempotency key, which the conversation keeps on the message or
	 * steer; once the send returns, the key it was delivered under (a resend of
	 * an earlier send keeps that one's).
	 */
	clientMessageId?: string;
	/**
	 * The send closes the keyboard (the send button does). Its room is laid out
	 * for the keyboard closed, and its move waits for the keyboard to finish.
	 */
	closesKeyboard?: boolean;
};

/** Whether `item` is what a send after `after` put in the conversation: the person's message, or their steer. */
export function isSentItem(item: ConversationItem, after: number): boolean {
	if (item.sequence <= after) return false;
	if (item.kind === "message") return item.role === "user" && item.origin === "human";
	return item.activityKind === "system" && item.detail?.event === "steer" && !item.detail.senderSessionId;
}

/** The idempotency key the conversation kept on a message or steer, when it has one. */
export function sentItemId(item: ConversationItem): string | undefined {
	if (item.kind === "message") return item.clientMessageId;
	return typeof item.detail?.clientMessageId === "string" ? item.detail.clientMessageId : undefined;
}

/**
 * Whether `item` can be the send's own message or steer. One carrying another
 * key is someone else's (another device, another agent's steer) and is passed
 * over; one without a key (an older daemon) is taken by its place after the
 * send began.
 */
export function matchesSend(item: ConversationItem, anchor: SendAnchor): boolean {
	if (!isSentItem(item, anchor.after)) return false;
	const id = sentItemId(item);
	return !anchor.clientMessageId || id === undefined || id === anchor.clientMessageId;
}

/** Whether the message just sent still waits for the turn that answers it to start; `nextTurnId` reads as sent whatever runs before it. */
export function awaitsTurn(snapshot: Pick<ConversationSnapshot, "turns" | "controller">, sent: ConversationItem | undefined, nextTurnId?: string): boolean {
	if (sent?.kind !== "message") return false;
	if (sent.id.startsWith(OPTIMISTIC_ID)) return true;
	if (!sent.turnId || (sent.turnId !== nextTurnId && snapshot.turns.some((turn) => turn.state === "running"))) return false;
	if (snapshot.controller.state === "stopped" || queueHeldByFailure(snapshot as ConversationSnapshot)) return false;
	return snapshot.turns.some((turn) => turn.id === sent.turnId && turn.state === "queued");
}

/** The queued turn of the message that woke its agent: it is taken after the agent's own greeting, and reads as sent until then. */
export function wakingTurnId(snapshot: Pick<ConversationSnapshot, "items" | "turns" | "controller"> | null | undefined, clientMessageId: string | undefined): string | undefined {
	if (!snapshot || !clientMessageId || snapshot.controller.state === "stopped" || queueHeldByFailure(snapshot as ConversationSnapshot)) return undefined;
	const turnId = snapshot.items.find((item) => item.kind === "message" && item.clientMessageId === clientMessageId)?.turnId;
	return snapshot.turns.some((turn) => turn.id === turnId && turn.state === "queued") ? turnId : undefined;
}

const OPTIMISTIC_ID = "optimistic:";
/** How long a returned send's early copy is drawn while the conversation does not show it under its key. */
export const OPTIMISTIC_SETTLED_MS = 10_000;

/**
 * The sent message as the list draws it before the conversation has it: a
 * human message in a turn of its own, or a steer in the running turn, after
 * everything loaded. It draws as the real one will, so the swap moves nothing.
 */
export function optimisticSentItem(anchor: SendAnchor, newest: number): ConversationItem | undefined {
	if (!anchor.text) return undefined;
	const base = { id: `${OPTIMISTIC_ID}${anchor.at}`, sequence: Math.max(newest, anchor.after) + 0.5, revision: 0, createdAt: new Date(anchor.at).toISOString() };
	if (anchor.kind === "steer") {
		return { ...base, kind: "activity", turnId: anchor.turnId, activityKind: "system", status: "completed", summary: anchor.text, detail: { event: "steer", text: anchor.text, clientMessageId: anchor.clientMessageId } };
	}
	return { ...base, turnId: base.id, kind: "message", role: "user", origin: "human", text: anchor.text, streaming: false, clientMessageId: anchor.clientMessageId };
}
