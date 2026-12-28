import type { CloudClientEvent } from "./conversation-types";

/**
 * A Cloud chat reads its history newest first: the newest page, then the half
 * hour before it, and older pages only as the reader scrolls up. The control
 * plane starts each page where the turns it selects start (the turn's prompt).
 * What that reads in can begin partway through an earlier turn (a prompt
 * queued while it ran), which shows from there until older pages load.
 */

export type CloudChatEventsPage = {
	events: CloudClientEvent[];
	hasMore: boolean;
	nextAfter: number;
	/** Only on a page read with `before`: older events remain above `after`. */
	hasOlder?: boolean;
	/** Only on a page read with `before`: the `before` of the next older page. */
	nextBefore?: number;
};

/** Keep only events newer than what is already held; the cursor never moves backwards. */
export function appendCloudEvents(existing: readonly CloudClientEvent[], incoming: readonly CloudClientEvent[]): CloudClientEvent[] {
	const last = existing.at(-1)?.sequence ?? 0;
	const fresh = incoming.filter((event) => event.sequence > last).sort((a, b) => a.sequence - b.sequence);
	return fresh.length ? [...existing, ...fresh] : (existing as CloudClientEvent[]);
}

/**
 * Both lists' events in sequence order, each once. The poll and the live stream
 * write the same cached list, so either may already hold events the other is
 * about to add; a union never drops one because the other got further ahead.
 */
export function mergeCloudEvents(existing: readonly CloudClientEvent[], incoming: readonly CloudClientEvent[]): CloudClientEvent[] {
	const last = existing.at(-1)?.sequence ?? 0;
	if (incoming.every((event, index) => event.sequence > last && (index === 0 || event.sequence > incoming[index - 1].sequence))) {
		return incoming.length ? [...existing, ...incoming] : (existing as CloudClientEvent[]);
	}
	const bySequence = new Map<number, CloudClientEvent>();
	for (const event of existing) bySequence.set(event.sequence, event);
	let added = false;
	for (const event of incoming) {
		if (bySequence.has(event.sequence)) continue;
		bySequence.set(event.sequence, event);
		added = true;
	}
	return added ? [...bySequence.values()].sort((a, b) => a.sequence - b.sequence) : (existing as CloudClientEvent[]);
}

export const CLOUD_CHAT_NEWEST = 9_007_199_254_740_991;
export const CLOUD_CHAT_LATEST_PAGE = 150;
export const CLOUD_CHAT_RECENT_MS = 30 * 60_000;
export const CLOUD_CHAT_OLDER_PAGE = 200;
/**
 * Older pages read, beyond the newest page and its recent half hour, while the
 * held events still hold no chat: a paused session's newest events can all be
 * pull request updates. Past it, "Load earlier messages" reads the rest.
 */
export const CLOUD_CHAT_READ_BACK_PAGES = 5;
/**
 * How long the read back waits, in all, for older pages another read has in
 * flight. A read that never settles (a hung request) ends the read back
 * there, and "Load earlier messages" reads on, instead of waiting forever.
 */
export const CLOUD_CHAT_READ_BACK_WAIT_MS = 30_000;
const CLOUD_CHAT_WIDE_PAGE = 500;

type ChatEventsClient = {
	listChatEvents(orgId: string, sessionId: string, query: { after?: number; before?: number; since?: string; limit?: number }): Promise<CloudChatEventsPage>;
};

/**
 * What the held event list lacks of the session's history. Undefined: nothing,
 * the list runs from the session's start (a control plane that cannot read
 * back, or a chat read back to its start).
 */
export type CloudChatHistory = {
	hasOlder: boolean;
	nextBefore: number;
	/** The half hour before the first page is still to be read. */
	recentPending: boolean;
};

/** A control plane that predates reading back answers a before read forward, without hasOlder. */
function readBack(page: CloudChatEventsPage): page is CloudChatEventsPage & { hasOlder: boolean } {
	return typeof page.hasOlder === "boolean";
}

/** Reads forward from a page until the control plane has no more: how an older control plane is read. */
async function readForward(client: ChatEventsClient, orgId: string, sessionId: string, events: CloudClientEvent[], page: CloudChatEventsPage, after: number): Promise<CloudClientEvent[]> {
	events = appendCloudEvents(events, page.events ?? []);
	while (page.hasMore) {
		if (page.nextAfter <= after) throw new Error("Cloud event cursor did not advance.");
		after = page.nextAfter;
		page = await client.listChatEvents(orgId, sessionId, { after, limit: CLOUD_CHAT_WIDE_PAGE });
		events = appendCloudEvents(events, page.events ?? []);
	}
	return events;
}

export type CloudChatRead = {
	events: CloudClientEvent[];
	/** The list starts over at `events`, lacking what `history` says (undefined: nothing). */
	startOver?: { history: CloudChatHistory | undefined };
};

/** The newest page, turn aligned; an older control plane reads the whole history forward instead. */
async function readLatest(client: ChatEventsClient, orgId: string, sessionId: string): Promise<CloudChatRead> {
	const page = await client.listChatEvents(orgId, sessionId, { before: CLOUD_CHAT_NEWEST, limit: CLOUD_CHAT_LATEST_PAGE });
	if (!readBack(page)) return { events: await readForward(client, orgId, sessionId, [], page, 0), startOver: { history: undefined } };
	return {
		events: page.events ?? [],
		startOver: {
			history: page.hasOlder
				? { hasOlder: true, nextBefore: page.nextBefore ?? page.events?.[0]?.sequence ?? CLOUD_CHAT_NEWEST, recentPending: true }
				: undefined,
		},
	};
}

/**
 * One read of a chat's events. With nothing held it reads the newest page.
 * Otherwise it reads what came after the newest held event; when more came
 * than one page holds, the events between are unknown, and older pages load
 * below the list, so nothing would fill them: the list starts over at the
 * newest page instead.
 */
export async function readCloudChatEvents(client: ChatEventsClient, orgId: string, sessionId: string, held: readonly CloudClientEvent[] | undefined): Promise<CloudChatRead> {
	if (!held?.length) return readLatest(client, orgId, sessionId);
	const after = held.at(-1)!.sequence;
	const page = await client.listChatEvents(orgId, sessionId, { after, before: CLOUD_CHAT_NEWEST, limit: CLOUD_CHAT_WIDE_PAGE });
	if (!readBack(page)) return { events: await readForward(client, orgId, sessionId, [...held], page, after) };
	if (page.hasOlder) return readLatest(client, orgId, sessionId);
	return { events: appendCloudEvents(held, page.events ?? []) };
}

/** What an older page read adds: the page's events, and what the list then lacks. `restart`: the control plane stopped reading back. */
export type CloudChatOlderRead =
	| { restart: true }
	| { restart?: false; older: CloudClientEvent[]; history: CloudChatHistory };

/**
 * Reads the page before the list's first event: the half hour before the
 * first page (`recent`), or the next older page. The caller puts it in front
 * of the list as it is by then (prependOlderCloudEvents).
 */
export async function readOlderCloudChatEvents(
	client: ChatEventsClient,
	orgId: string,
	sessionId: string,
	held: readonly CloudClientEvent[],
	history: CloudChatHistory,
	{ recent = false }: { recent?: boolean } = {},
): Promise<CloudChatOlderRead> {
	const oldestAt = Date.parse(held[0]?.createdAt ?? "");
	const since = recent && Number.isFinite(oldestAt) ? new Date(oldestAt - CLOUD_CHAT_RECENT_MS).toISOString() : undefined;
	const page = await client.listChatEvents(orgId, sessionId, { before: history.nextBefore, limit: recent ? CLOUD_CHAT_WIDE_PAGE : CLOUD_CHAT_OLDER_PAGE, since });
	// The control plane no longer reads back (a rollback): the whole history is read again, forward.
	if (!readBack(page)) return { restart: true };
	return {
		older: page.events ?? [],
		history: {
			hasOlder: page.hasOlder,
			nextBefore: page.nextBefore ?? page.events?.[0]?.sequence ?? history.nextBefore,
			recentPending: recent ? false : history.recentPending,
		},
	};
}

/** An older page in front of the list as it is now: only what is below its first event. */
export function prependOlderCloudEvents(held: CloudClientEvent[], older: readonly CloudClientEvent[]): CloudClientEvent[] {
	const first = held[0]?.sequence ?? Infinity;
	const front = older.filter((event) => event.sequence < first).sort((a, b) => a.sequence - b.sequence);
	return front.length ? [...front, ...held] : held;
}

/**
 * Streamed events the list can take: none below its first event while older
 * history remains, where they would leave a hole older pages cannot fill.
 */
export function streamedCloudChatEvents(held: readonly CloudClientEvent[], history: CloudChatHistory | undefined, incoming: CloudClientEvent[]): CloudClientEvent[] {
	const first = held[0]?.sequence;
	if (first === undefined || !history?.hasOlder) return incoming;
	return incoming.filter((event) => event.sequence >= first);
}
