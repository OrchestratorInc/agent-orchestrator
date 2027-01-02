import type { Query, QueryClient } from "@tanstack/react-query";
import { CloudCpError, type CloudCpClient, type CloudCpClientEvent } from "./cloud-cp";

import {
	CLOUD_CHAT_READ_BACK_PAGES, CLOUD_CHAT_READ_BACK_WAIT_MS, readCloudChatEvents,
	readOlderCloudChatEvents, mergeCloudEvents, prependOlderCloudEvents, appendCloudEvents,
	streamedCloudChatEvents as filterStreamedCloudEvents, type CloudChatOlderRead,
	type CloudChatHistory as SharedCloudChatHistory,
} from "../../../../packages/shared/cloud/chat-history";
export {
	CLOUD_CHAT_NEWEST, CLOUD_CHAT_LATEST_PAGE, CLOUD_CHAT_RECENT_MS, CLOUD_CHAT_OLDER_PAGE,
	CLOUD_CHAT_READ_BACK_PAGES, CLOUD_CHAT_READ_BACK_WAIT_MS, readCloudChatEvents,
	mergeCloudEvents, type CloudChatRead,
} from "../../../../packages/shared/cloud/chat-history";

/**
 * How long a closed chat keeps its events: reopened within it, the
 * conversation shows at once and only what is newer is read. React Query's
 * default (5 min) made a chat reopened after a short break read its whole
 * history again behind a blank screen.
 */
export const CHAT_EVENTS_CACHE_MS = 60 * 60_000;
/** How long a chat's read waits for a page before it asks again, beside the requests still running. In all, the 300 s the desktop app gives a request. */
const CLOUD_CHAT_PAGE_WAITS_MS = [15_000, 30_000, 60_000, 60_000, 135_000];
/** How soon it first asks again when the newest request fails while earlier ones still run (twice as long each time, up to the first wait above), and how often a closed chat's read looks whether it is open. */
const CLOUD_CHAT_PAGE_RETRY_MS = 1_000;
/** The longest an older page is held, in all, while the control plane asks the chat to wait: a longer wait fails it, so the chat does not read as loading all that time. */
const CLOUD_CHAT_OLDER_WAIT_MAX_MS = 120_000;

type ChatEventsClient = Pick<CloudCpClient, "listChatEvents">;

/**
 * What the cached event list holds of the session's history. No entry: the
 * whole history, from the session's start (a control plane that cannot read
 * back from a sequence, or a chat that has read back to its start).
 */
export interface CloudChatHistory extends SharedCloudChatHistory {
	/** The read of that half hour has not succeeded: under way, or failed. */
	recentUnread?: true;
	/** An older page is being read. */
	loadingOlder: boolean;
	/** Changes each time the list starts over, so a page read for an earlier list is dropped. */
	generation: number;
	/**
	 * This list's read back to the conversation (readBackToCloudChat): under
	 * way, or ended. Absent until it starts. Kept with the list, not a view, so
	 * a chat shown again (or in another view) never reads back twice; a list
	 * that starts over has none, so its newest page reads back on its own.
	 */
	readBack?: "running" | "ended";
}

export function cloudChatEventsKey(orgId: string, sessionId: string) {
	return ["cloud-chat-events", orgId, sessionId] as const;
}

export function cloudChatHistoryKey(orgId: string, sessionId: string) {
	return ["cloud-chat-history", orgId, sessionId] as const;
}

/**
 * Reads older pages while the held events show none of the conversation
 * (`holdsConversation`: none of it would show) and older ones remain, at most
 * `pages` of them, once per list: a paused session's newest events can all be
 * pull request updates (or comments, or an edit whose message is older), and a
 * chat showing none of its messages would read as a new one. The list's
 * history records the read (readBack) while it runs and once it ends. A page
 * another read already has in flight (the chat filling its view) is waited
 * for, not counted.
 */
export async function readBackToCloudChat(
	queryClient: QueryClient,
	client: ChatEventsClient,
	orgId: string,
	sessionId: string,
	{ holdsConversation, pages = CLOUD_CHAT_READ_BACK_PAGES, waitMs = CLOUD_CHAT_READ_BACK_WAIT_MS }: { holdsConversation: (events: CloudCpClientEvent[]) => boolean; pages?: number; waitMs?: number },
): Promise<void> {
	const eventsKey = cloudChatEventsKey(orgId, sessionId);
	const historyKey = cloudChatHistoryKey(orgId, sessionId);
	const started = queryClient.getQueryData<CloudChatHistory>(historyKey);
	if (!started || started.readBack) return;
	const { generation } = started;
	queryClient.setQueryData<CloudChatHistory>(historyKey, { ...started, readBack: "running" });
	let waited = 0;
	try {
		for (let read = 0; read < pages;) {
			const history = queryClient.getQueryData<CloudChatHistory>(historyKey);
			const events = queryClient.getQueryData<CloudCpClientEvent[]>(eventsKey);
			// A list that started over reads back on its own.
			if (history?.generation !== generation || !history.hasOlder || !events || holdsConversation(events)) return;
			if (history.loadingOlder) {
				if (waited >= waitMs) return;
				await new Promise((resolve) => setTimeout(resolve, 50));
				waited += 50;
				continue;
			}
			read++;
			await loadOlderCloudChatEvents(queryClient, client, orgId, sessionId);
		}
	} finally {
		// After the last page's own update, so no view shows the list settled before it.
		queryClient.setQueryData<CloudChatHistory>(historyKey, (current) =>
			current?.generation === generation ? { ...current, readBack: "ended" } : current);
	}
}

/** Clear each Cloud chat and its direct session lookup on sign-out or account switch.
 * A second account can belong to the same organization without access to the same workers. */
export function clearCloudChatCaches(queryClient: QueryClient): void {
	for (const key of ["cloud-session", "cloud-chat-events", "cloud-chat-history", "cloud-side-chats", "cloud-script-steps", "cloud-asides", "cloud-aside", "cloud-sent-messages"]) queryClient.removeQueries({ queryKey: [key] });
}

/** The cached list lacks the session's oldest events. */
export function cloudChatHistoryPartial(queryClient: QueryClient, orgId: string, sessionId: string): boolean {
	return Boolean(queryClient.getQueryData<CloudChatHistory>(cloudChatHistoryKey(orgId, sessionId))?.hasOlder);
}


/** The newest read of each chat: one it replaced asks for nothing more. */
const newestReads = new WeakMap<Query, symbol>();

type Cooldown = { until: number; error: unknown };
/** Until when the control plane asked each chat (by its query) to wait, and the error that said so. Every read of the chat's list asks for nothing before then. */
const cooldowns = new WeakMap<object, Cooldown>();

/** The control plane turned the request down: the same one would only be refused again, except a 401 once the sign-in is renewed. */
export function isRefusal(error: unknown): boolean {
	return error instanceof CloudCpError && error.status >= 400 && error.status < 500 && ![401, 408, 429].includes(error.status);
}

function cooldownOf(chat: object): Cooldown | undefined {
	const cooldown = cooldowns.get(chat);
	return cooldown && Date.now() < cooldown.until ? cooldown : undefined;
}

function coolDown(chat: object, error: unknown): void {
	if (!(error instanceof CloudCpError) || isRefusal(error)) return;
	const until = Date.now() + (error.retryAfterMs ?? 0);
	if (until > (cooldowns.get(chat)?.until ?? Date.now())) cooldowns.set(chat, { until, error });
}

/** Asks again when no answer comes in time, or soon after a failure (no sooner than the control plane allows, and after a refusal only if the chat reopens) beside a request still running, so a hung request cannot stall the chat. Takes whichever answer lands first. While the chat is closed it only waits. */
async function firstAnswer<T>(ask: () => Promise<T>, chat: { open: () => boolean; replaced: () => boolean; onReopen: (reopened: () => void) => () => void; cooldown: () => Cooldown | undefined; coolDown: (error: unknown) => void }): Promise<T> {
	const cooldown = chat.cooldown();
	if (cooldown) throw cooldown.error;
	const late = Symbol("late");
	const asked: Promise<T>[] = [];
	let askedAt = 0;
	let failures = 0;
	let refused = false;
	let wake = () => {};
	const unsubscribe = chat.onReopen(() => wake());
	try {
		for (const waitMs of CLOUD_CHAT_PAGE_WAITS_MS) {
			const until = Date.now() + waitMs;
			while (Date.now() < until) {
				const asks = !asked.length || (chat.open() && !refused && !chat.cooldown());
				if (asks) {
					asked.push(ask());
					askedAt = Date.now();
				}
				const reopened = new Promise<void>((resolve) => { wake = resolve; });
				const timers: ReturnType<typeof setTimeout>[] = [];
				const after = (ms: number) => new Promise<typeof late>((resolve) => { timers.push(setTimeout(() => resolve(late), ms)); });
				const retry = (error: unknown) => {
					refused ||= isRefusal(error);
					chat.coolDown(error);
					return after(Math.min(CLOUD_CHAT_PAGE_RETRY_MS * 2 ** failures++, CLOUD_CHAT_PAGE_WAITS_MS[0]));
				};
				try {
					const answer = await Promise.race([
						Promise.any(asked),
						after(until - Date.now()),
						asks ? asked.at(-1)!.catch(retry) : after(CLOUD_CHAT_PAGE_RETRY_MS),
						reopened.then(() => {
							refused = false;
							return after(askedAt + CLOUD_CHAT_PAGE_WAITS_MS[0] - Date.now());
						}),
					]);
					if (chat.replaced()) throw new DOMException("A newer read replaced this one.", "AbortError");
					if (answer !== late) return answer as T;
				} catch (error) {
					throw error instanceof AggregateError ? error.errors.at(-1) : error;
				} finally {
					timers.forEach(clearTimeout);
				}
			}
		}
		throw new DOMException("Orchestrator Cloud did not answer in time.", "TimeoutError");
	} finally {
		unsubscribe();
	}
}

/** Calls `reopened` each time the chat reading the query closes and opens again. */
function onChatReopen(queryClient: QueryClient, query: Query | undefined, reopened: () => void): () => void {
	if (!query) return () => {};
	let wasOpen = query.isActive();
	let closed = false;
	return queryClient.getQueryCache().subscribe((event) => {
		if (event.query !== query) return;
		const isOpen = query.isActive();
		if (isOpen && closed) reopened();
		closed = !isOpen && (closed || wasOpen);
		wasOpen = isOpen;
	});
}

/**
 * Reads a chat's events and records what the list holds: the chat's query
 * function. The live stream may have added events while the read ran; they
 * are kept, except below a list that started over (the stream replays from
 * the old list's end, and the rows between are read as older pages).
 */
export async function loadCloudChatHistory(queryClient: QueryClient, client: ChatEventsClient, orgId: string, sessionId: string): Promise<CloudCpClientEvent[]> {
	const eventsKey = cloudChatEventsKey(orgId, sessionId);
	const query = queryClient.getQueryCache().find({ queryKey: eventsKey, exact: true });
	const thisRead = Symbol("read");
	if (query) newestReads.set(query, thisRead);
	const cooled = query ?? {};
	const chat = {
		open: () => !query || query.isActive(),
		replaced: () => query !== undefined && newestReads.get(query) !== thisRead,
		onReopen: (reopened: () => void) => onChatReopen(queryClient, query, reopened),
		cooldown: () => cooldownOf(cooled),
		coolDown: (error: unknown) => coolDown(cooled, error),
	};
	const patient: ChatEventsClient = { listChatEvents: (...args) => firstAnswer(() => client.listChatEvents(...args), chat) };
	const read = await readCloudChatEvents(patient, orgId, sessionId, queryClient.getQueryData<CloudCpClientEvent[]>(eventsKey));
	const current = queryClient.getQueryData<CloudCpClientEvent[]>(eventsKey) ?? [];
	if (!read.startOver) return mergeCloudEvents(current, read.events);
	const historyKey = cloudChatHistoryKey(orgId, sessionId);
	const previous = queryClient.getQueryData<CloudChatHistory>(historyKey);
	const next = read.startOver.history;
	if (next) {
		queryClient.setQueryData<CloudChatHistory>(historyKey, { ...next, loadingOlder: false, generation: (previous?.generation ?? 0) + 1 });
	} else if (previous) {
		// The whole history: no older pages, and none in flight may land.
		queryClient.setQueryData<CloudChatHistory>(historyKey, { hasOlder: false, nextBefore: 0, recentPending: false, loadingOlder: false, generation: previous.generation + 1 });
	}
	return appendCloudEvents(read.events, current);
}

/**
 * Streamed events the list can take: none below its first event while older
 * history remains, where they would leave a hole older pages cannot fill.
 */
export function streamedCloudChatEvents(queryClient: QueryClient, orgId: string, sessionId: string, current: readonly CloudCpClientEvent[], events: CloudCpClientEvent[]): CloudCpClientEvent[] {
	return filterStreamedCloudEvents(current, queryClient.getQueryData<CloudChatHistory>(cloudChatHistoryKey(orgId, sessionId)), events);
}

/**
 * Reads the page before the list's first event and adds it in front: the half
 * hour before the first page (`recent`), or the next older page, which the
 * chat reads as the reader scrolls up. One read at a time; a page read for a
 * list that has since started over is dropped. While the control plane has
 * asked the chat to wait, the read waits too (up to CLOUD_CHAT_OLDER_WAIT_MAX_MS), and
 * the recent half hour stays pending if its first try meets such a wait.
 */
export async function loadOlderCloudChatEvents(
	queryClient: QueryClient,
	client: ChatEventsClient,
	orgId: string,
	sessionId: string,
	{ recent = false }: { recent?: boolean } = {},
): Promise<void> {
	const eventsKey = cloudChatEventsKey(orgId, sessionId);
	const historyKey = cloudChatHistoryKey(orgId, sessionId);
	const history = queryClient.getQueryData<CloudChatHistory>(historyKey);
	const events = queryClient.getQueryData<CloudCpClientEvent[]>(eventsKey);
	if (!history || !events || history.loadingOlder) return;
	if (!history.hasOlder) {
		if (history.recentPending) queryClient.setQueryData<CloudChatHistory>(historyKey, { ...history, recentPending: false });
		return;
	}
	const generation = history.generation;
	const query = queryClient.getQueryCache().find({ queryKey: eventsKey, exact: true })!;
	const settle = (update: Partial<CloudChatHistory>) => queryClient.setQueryData<CloudChatHistory>(historyKey, (current) =>
		current?.generation === generation ? { ...current, loadingOlder: false, ...update } : current);
	settle({ loadingOlder: true });
	let waited = false;
	const giveUpAt = Date.now() + CLOUD_CHAT_OLDER_WAIT_MAX_MS;
	for (let cooldown = cooldownOf(query); cooldown; cooldown = cooldownOf(query)) {
		if (cooldown.until > giveUpAt) {
			settle(recent ? { recentPending: false, recentUnread: true } : {});
			throw cooldown.error;
		}
		waited = true;
		await new Promise((resolve) => setTimeout(resolve, CLOUD_CHAT_PAGE_RETRY_MS));
		if (queryClient.getQueryCache().get(query.queryHash) !== query || queryClient.getQueryData<CloudChatHistory>(historyKey)?.generation !== generation) {
			settle({});
			return;
		}
	}
	if (recent) settle({ loadingOlder: true, recentPending: false, recentUnread: true });
	let read: CloudChatOlderRead;
	try {
		read = await readOlderCloudChatEvents(client, orgId, sessionId, events, history, { recent });
	} catch (error) {
		coolDown(query, error);
		settle(recent && !waited && cooldownOf(query)?.error === error ? { recentPending: true } : {});
		throw error;
	}
	if (queryClient.getQueryData<CloudChatHistory>(historyKey)?.generation !== generation) return;
	if (read.restart) {
		// The control plane no longer reads back (a rollback): read the whole history again, forward.
		settle({ hasOlder: false, recentUnread: undefined });
		await queryClient.resetQueries({ queryKey: eventsKey, exact: true });
		return;
	}
	queryClient.setQueryData<CloudCpClientEvent[]>(eventsKey, (current) => {
		if (!current) return current;
		return prependOlderCloudEvents(current, read.older);
	});
	settle({ hasOlder: read.history.hasOlder, nextBefore: read.history.nextBefore, recentUnread: undefined });
}
