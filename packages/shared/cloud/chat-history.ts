import type { CloudClientEvent } from "./conversation-types";

export type CloudChatEventsPage = {
	events: CloudClientEvent[];
	hasMore: boolean;
	nextAfter: number;
	hasOlder?: boolean;
	nextBefore?: number;
};

export function appendCloudEvents(existing: readonly CloudClientEvent[], incoming: readonly CloudClientEvent[]): CloudClientEvent[] {
	const last = existing.at(-1)?.sequence ?? 0;
	const fresh = incoming.filter((event) => event.sequence > last).sort((a, b) => a.sequence - b.sequence);
	return fresh.length ? [...existing, ...fresh] : (existing as CloudClientEvent[]);
}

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
export const CLOUD_CHAT_READ_BACK_PAGES = 5;
export const CLOUD_CHAT_READ_BACK_WAIT_MS = 30_000;
const CLOUD_CHAT_WIDE_PAGE = 500;

type ChatEventsClient = {
	listChatEvents(orgId: string, sessionId: string, query: { after?: number; before?: number; since?: string; limit?: number }): Promise<CloudChatEventsPage>;
};

export type CloudChatHistory = {
	hasOlder: boolean;
	nextBefore: number;
	recentPending: boolean;
};

function readBack(page: CloudChatEventsPage): page is CloudChatEventsPage & { hasOlder: boolean } {
	return typeof page.hasOlder === "boolean";
}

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
	startOver?: { history: CloudChatHistory | undefined };
};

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

export async function readCloudChatEvents(client: ChatEventsClient, orgId: string, sessionId: string, held: readonly CloudClientEvent[] | undefined): Promise<CloudChatRead> {
	if (!held?.length) return readLatest(client, orgId, sessionId);
	const after = held.at(-1)!.sequence;
	const page = await client.listChatEvents(orgId, sessionId, { after, before: CLOUD_CHAT_NEWEST, limit: CLOUD_CHAT_WIDE_PAGE });
	if (!readBack(page)) return { events: await readForward(client, orgId, sessionId, [...held], page, after) };
	if (page.hasOlder) return readLatest(client, orgId, sessionId);
	return { events: appendCloudEvents(held, page.events ?? []) };
}

export type CloudChatOlderRead =
	| { restart: true }
	| { restart?: false; older: CloudClientEvent[]; history: CloudChatHistory };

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

export function prependOlderCloudEvents(held: CloudClientEvent[], older: readonly CloudClientEvent[]): CloudClientEvent[] {
	const first = held[0]?.sequence ?? Infinity;
	const front = older.filter((event) => event.sequence < first).sort((a, b) => a.sequence - b.sequence);
	return front.length ? [...front, ...held] : held;
}

export function streamedCloudChatEvents(held: readonly CloudClientEvent[], history: CloudChatHistory | undefined, incoming: CloudClientEvent[]): CloudClientEvent[] {
	const first = held[0]?.sequence;
	if (first === undefined || !history?.hasOlder) return incoming;
	return incoming.filter((event) => event.sequence >= first);
}
