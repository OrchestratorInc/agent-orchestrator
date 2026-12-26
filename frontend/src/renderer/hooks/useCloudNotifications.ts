import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { subscribeCloudNotificationHints, type CloudNotificationHint } from "../lib/cloud-notification-hints";
import {
	activeCloudNotification,
	ASIDE_REPLY,
	cloudInboxQueryKey,
	cloudInboxSupport,
	cloudInboxSupportConfirmed,
	cloudInboxUnavailable,
	cloudNotificationsQueryKey,
	MENTIONED,
	mentionsNotification,
	probeCloudInbox,
	publishLiveCloudNotificationEvent,
	subscribeCloudInboxSupport,
} from "../lib/cloud-notifications";
import { CloudCpError } from "../lib/cloud-cp/errors";
import { subscribeMyNotificationEventsBridged, subscribeNotificationEventsBridged } from "../lib/cloud-cp/stream-bridge";
import type { CloudCpClient } from "../lib/cloud-cp/client";
import type { CloudCpNotification, CloudCpNotificationEvent, CloudCpNotificationEventsResponse, CloudCpNotificationListResponse } from "../lib/cloud-cp/types";
import { useCloudCp } from "./useCloudCp";
import { useCloudOrg } from "./useCloudOrg";
import { useMentionsOffered } from "./useMentionsOffered";
import { cloudSessionsQueryKey, sharedCloudWorkspacesQueryKey } from "./useWorkspaceQuery";
import { orchestratorChildrenQueryKey } from "./useOrchestratorChildren";
import { jitteredMs, subscribeCloudTicker } from "../lib/cloud-poll";

type UseCloudNotificationsOptions = {
	/**
	 * Open this instance's own live stream. The shell's CloudNotificationRuntime
	 * already keeps the list live, so readers of that list pass false rather
	 * than holding a duplicate stream.
	 */
	live?: boolean;
};

/**
 * Which list the bell shows: "inbox" is the caller's notifications from every
 * organization (/me/notifications, so a mentioned guest gets theirs too);
 * "legacy" is the active organization's list, on a control plane from before
 * mentions (its /me route answers 404, 405 or 501); "pending" until the first
 * answer.
 */
export type CloudNotificationsMode = "pending" | "inbox" | "legacy";

// Reconnect pacing for the live stream: quick after a clean close, backing off
// while the control plane keeps failing so an outage isn't hammered.
const STREAM_RETRY_MS = 1000;
const STREAM_RETRY_MAX_MS = 30_000;
// A refused stream (429 with Retry-After: the caller or the control plane holds
// as many streams as it may) opens again no sooner than its Retry-After, counted up to this,
// and up to STREAM_RETRY_AFTER_JITTER of it later still, so apps refused
// together do not all come back together.
const STREAM_RETRY_AFTER_MAX_MS = 30 * 60_000;
const STREAM_RETRY_AFTER_JITTER = 0.2;
// While a refused stream waits, the events it would have carried are read as
// JSON on a paced timer from this interval: about this while active, 2 minutes
// while idle, none while away (cloud-poll's levels).
const REFUSED_EVENTS_READ_MS = 60_000;
// An inbox read this fresh is still a safe cursor for a new stream: the probe
// that found the inbox has usually just made it.
const STREAM_CURSOR_MAX_AGE_MS = 5000;
// No two reads a burst of refreshes starts (stream events, hints, stream ends)
// begin closer together than this; see coalescedRefresh.
const REFRESH_MIN_GAP_MS = 1000;
// Hint ids remembered per stream, so a hint delivered on several terminal sockets reads once.
const MAX_SEEN_HINTS = 200;
/** At most this many ids go in one state change (the contract's cap). */
const MAX_STATE_CHANGE_IDS = 200;

const EMPTY: CloudCpNotification[] = [];

export function useCloudNotifications(
	status: "all" | "unread" | "read" = "all",
	{ live = true }: UseCloudNotificationsOptions = {},
) {
	const { client, ready, baseUrl, userId } = useCloudCp();
	const { org } = useCloudOrg();
	const orgId = org?.id ?? "";
	// Normalize the base URL once so the query key and every invalidation agree.
	// A trailing slash otherwise makes the invalidation key miss the query key,
	// so live updates would only land on mount/focus.
	const base = baseUrl.replace(/\/+$/, "");
	const queryClient = useQueryClient();
	const support = useCloudInboxSupport(base);
	const confirmed = useSyncExternalStore(subscribeCloudInboxSupport, () => cloudInboxSupportConfirmed(base));
	const signedIn = ready && base !== "" && userId !== "";
	// Mention and comment thread rows show only while the offering lists mentions.
	const mentionsOffered = useMentionsOffered(ready);
	const mode: CloudNotificationsMode = !signedIn ? "pending" : support === "supported" ? "inbox" : support === "unsupported" ? "legacy" : "pending";

	// The inbox read doubles as the probe that tells the two lists apart. A
	// remembered "unsupported" still asks once this run: the control plane may
	// have been upgraded since.
	const inboxKey = cloudInboxQueryKey(base, userId);
	const inboxQuery = useQuery({
		queryKey: inboxKey,
		enabled: signedIn && (support !== "unsupported" || !confirmed),
		retry: retryInboxRead,
		queryFn: () => probeCloudInbox(base, () => client.listMyNotifications({ status: "all" })),
	});
	const legacyKey = cloudNotificationsQueryKey(base, orgId, userId, status);
	const legacyQuery = useQuery({
		queryKey: legacyKey,
		enabled: signedIn && orgId !== "" && mode === "legacy",
		queryFn: async () => client.listNotifications(orgId, { status }),
	});

	useInboxStream(live && mode === "inbox", client, base, userId, queryClient);
	useLegacyStream(live && mode === "legacy" && orgId !== "", client, base, orgId, userId, status, queryClient);

	const active = mode === "legacy" ? legacyQuery : inboxQuery;
	// Cleared rows are hidden per signed-in user: notifications belong to one
	// recipient, and an org can be shared by several accounts on this device.
	// The inbox has no delete either, so its rows clear the same way, under "me".
	const storageKey = clearStorageKey(base, mode === "legacy" ? orgId : "me", userId);
	const loaded = mode === "pending" ? undefined : active.data?.items;
	const clears = useSyncExternalStore(subscribeClears, () => readClearsRaw(storageKey));
	const items = useMemo(() => {
		const state = parseClears(clears);
		// A resolved mention or aside reply is done: it leaves the bell. The inbox is
		// read whole ("all"), so a status asked for is applied here.
		return (loaded ?? EMPTY).filter((item) => !isCleared(item, state) && activeCloudNotification(item) && (mentionsOffered || !mentionsNotification(item)) &&
			(mode !== "inbox" || status === "all" || item.status === status));
	}, [clears, loaded, mentionsOffered, mode, status]);
	// The server's unread total, less the unread mention and thread rows it lists
	// while mentions are not offered (they are not shown, so they are not counted).
	// A resolved one is already out of the count (resolveInCache), so only open ones come off.
	const hiddenUnread = mentionsOffered ? 0 : (loaded ?? EMPTY).filter((item) => item.status === "unread" && mentionsNotification(item) && activeCloudNotification(item)).length;
	const unreadCount = Math.max(0, (mode === "pending" ? 0 : active.data?.unreadCount ?? 0) - hiddenUnread);

	// A cleared row the control plane re-raises (in place: status back to unread,
	// updated_at bumped, as a repeated mention does) is revived for good, so
	// marking it read later cannot hide it again.
	useEffect(() => {
		const state = parseClears(readClearsRaw(storageKey));
		const revived = (loaded ?? EMPTY).filter((item) => isRevived(item, state));
		if (revived.length === 0) return;
		const ids = { ...state.ids };
		for (const item of revived) ids[item.id] = null;
		writeClears(storageKey, { ...state, ids });
	}, [loaded, storageKey]);

	const invalidateAll = useCallback(async () => {
		if (mode === "inbox") await queryClient.invalidateQueries({ queryKey: cloudInboxQueryKey(base, userId) });
		else await queryClient.invalidateQueries({ queryKey: ["cloud-notifications", base, orgId, userId] });
	}, [base, mode, orgId, queryClient, userId]);
	const markAllRead = useCallback(async () => {
		if (mode === "inbox") {
			await client.changeMyNotificationState({ all: true, read: true });
			await invalidateAll();
			return;
		}
		if (mode !== "legacy" || orgId === "") return;
		await client.markNotificationsRead(orgId);
		await invalidateAll();
	}, [client, invalidateAll, mode, orgId]);
	// Acknowledge concrete ids only. On the org list the control plane answers
	// 404 for a row that is already read, which is the goal, so that is not a
	// failure here; the inbox changes nothing for such an id.
	const markRead = useCallback(async (notificationIds: string[]) => {
		const ids = [...new Set(notificationIds)];
		if (ids.length === 0) return;
		if (mode === "inbox") {
			markReadInCache(queryClient, inboxKey, (row) => ids.includes(row.id));
			try {
				for (let start = 0; start < ids.length; start += MAX_STATE_CHANGE_IDS) {
					await client.changeMyNotificationState({ ids: ids.slice(start, start + MAX_STATE_CHANGE_IDS), read: true });
				}
			} finally {
				await invalidateAll();
			}
			return;
		}
		if (mode !== "legacy" || orgId === "") return;
		try {
			await Promise.all(ids.map((id) => client.markNotificationsRead(orgId, [id]).catch(ignoreAlreadyRead)));
		} finally {
			await invalidateAll();
		}
	}, [client, inboxKey, invalidateAll, mode, orgId, queryClient]);
	// There is no delete: clearing marks rows read on the control plane and
	// hides them on this device. Markers are the server's own timestamps, so
	// local clock skew cannot hide a newer notification.
	const clearAll = useCallback(async () => {
		if (mode === "pending" || (mode === "legacy" && orgId === "")) return;
		const rows = loaded ?? EMPTY;
		const previous = readClearsRaw(storageKey);
		const state = parseClears(previous);
		const newest = rows.reduce((max, item) => Math.max(max, timestamp(item.createdAt)), state.before);
		const ids: CloudClears["ids"] = {};
		for (const [id, marker] of Object.entries(state.ids)) if (marker !== null) ids[id] = marker;
		for (const item of rows) ids[item.id] = timestamp(item.updatedAt);
		writeClears(storageKey, { before: newest, ids });
		try {
			await markAllRead();
		} catch (error) {
			restoreClears(storageKey, previous);
			throw error;
		}
	}, [loaded, markAllRead, mode, orgId, storageKey]);
	const clearOne = useCallback(async (notification: CloudNotificationRow) => {
		if (mode === "pending" || (mode === "legacy" && orgId === "")) return;
		const previous = readClearsRaw(storageKey);
		const state = parseClears(previous);
		writeClears(storageKey, { ...state, ids: { ...state.ids, [notification.id]: timestamp(notification.updatedAt) } });
		try {
			if (notification.status === "unread") await markRead([notification.id]);
		} catch (error) {
			// Put the row back so the list agrees with the error it reports.
			restoreClears(storageKey, previous);
			throw error;
		}
	}, [markRead, mode, orgId, storageKey]);
	return {
		...active,
		data: mode === "pending" ? undefined : active.data,
		isLoading: signedIn && (mode === "pending" ? inboxQuery.isLoading : active.isLoading),
		mode,
		items,
		unreadCount,
		markAllRead,
		markRead,
		clearAll,
		clearOne,
	};
}

/**
 * Whether the signed-in control plane has mentions and the personal inbox, as
 * the inbox probe learned it (or the last run did): "unknown" until then.
 */
export function useCloudInboxSupport(baseUrl: string) {
	return useSyncExternalStore(subscribeCloudInboxSupport, () => cloudInboxSupport(baseUrl));
}

/**
 * Reads the mentions and aside replies a session raised for this person
 * (opening the session reads them; an unseen reply keeps its dot on the
 * message's aside icon). The rows read at once in the cache, so no badge
 * shows while the person is looking; the inbox is read again after the
 * control plane answers.
 */
export async function readCloudSessionMentions(
	queryClient: QueryClient,
	client: Pick<CloudCpClient, "changeMyNotificationState">,
	baseUrl: string,
	userId: string,
	orgId: string,
	sessionId: string,
): Promise<void> {
	const key = cloudInboxQueryKey(baseUrl, userId);
	const here = (row: CloudCpNotification) => row.sessionId === sessionId && row.orgId === orgId && row.status === "unread";
	const unreadMention = (row: CloudCpNotification) => here(row) && row.type === MENTIONED;
	const unreadReply = (row: CloudCpNotification) => here(row) && row.type === ASIDE_REPLY;
	const rows = queryClient.getQueryData<CloudCpNotificationListResponse>(key)?.items ?? [];
	const mentions = rows.some(unreadMention);
	const replyIds = rows.filter(unreadReply).map((row) => row.id);
	if (!orgId || !sessionId || (!mentions && replyIds.length === 0)) return;
	markReadInCache(queryClient, key, (row) => unreadMention(row) || unreadReply(row));
	try {
		if (mentions) await client.changeMyNotificationState({ orgId, sessionId, read: true });
		for (let start = 0; start < replyIds.length; start += MAX_STATE_CHANGE_IDS) {
			await client.changeMyNotificationState({ ids: replyIds.slice(start, start + MAX_STATE_CHANGE_IDS), read: true });
		}
	} finally {
		await queryClient.invalidateQueries({ queryKey: key });
	}
}

function retryInboxRead(failureCount: number, error: unknown): boolean {
	return !cloudInboxUnavailable(error) && failureCount < 3;
}

function resolveInCache(queryClient: QueryClient, key: readonly unknown[], resolved: CloudCpNotification): void {
	queryClient.setQueryData<CloudCpNotificationListResponse>(key, (page) => {
		const current = page?.items.find((row) => row.id === resolved.id);
		if (!page || !current || current.resolvedAt) return page;
		const resolvedAt = resolved.resolvedAt ?? new Date().toISOString();
		const items = page.items.map((row) => row.id === resolved.id ? { ...row, resolvedAt } : row);
		const dropped = current.status === "unread" && !activeCloudNotification({ type: current.type, resolvedAt });
		return { ...page, items, unreadCount: dropped ? Math.max(0, page.unreadCount - 1) : page.unreadCount };
	});
}

function markReadInCache(queryClient: QueryClient, key: readonly unknown[], match: (row: CloudCpNotification) => boolean): void {
	queryClient.setQueryData<CloudCpNotificationListResponse>(key, (page) => {
		if (!page) return page;
		let read = 0;
		let changed = false;
		const items = page.items.map((row) => {
			if (row.status !== "unread" || !match(row)) return row;
			changed = true;
			// A resolved mention or reply already left the unread count (resolveInCache).
			if (activeCloudNotification(row)) read += 1;
			return { ...row, status: "read" as const };
		});
		return changed ? { ...page, items, unreadCount: Math.max(0, page.unreadCount - read) } : page;
	});
}

/** Resolves after `ms`, or at once when the signal aborts. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
	return new Promise<void>((resolve) => {
		const onAbort = () => { clearTimeout(timer); resolve(); };
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

/**
 * How long a stream the control plane refused with a Retry-After (a 429, as
 * the session list's stream reads it) waits before it opens again; 0 for a
 * failure that names no wait.
 */
function refusedForMs(error: CloudCpError): number {
	const asked = error.retryAfterMs;
	if (asked === undefined || !(asked > 0)) return 0;
	return Math.round(Math.min(asked, STREAM_RETRY_AFTER_MAX_MS) * (1 + Math.random() * STREAM_RETRY_AFTER_JITTER));
}

/** What a refused stream reads while it waits; see waitOutRefusal. */
interface RefusalReads {
	/** One paced timer for every loop of the same stream. */
	key: string;
	/** The sequence to read the events after; undefined reads the list instead, which gives one. */
	cursor(): number | undefined;
	readEvents(after: number, signal: AbortSignal): Promise<CloudCpNotificationEventsResponse>;
	/** A page that has events: take them in, which reads the list. */
	onEvents(events: CloudCpNotificationEvent[]): void;
	readList(): void;
}

/**
 * Waits `ms` for a refused stream. Meanwhile it reads the events the stream
 * would have carried, as JSON after the cursor (an indexed read, unlike the
 * list), on a paced timer: about REFUSED_EVENTS_READ_MS while someone uses the
 * app, 2 minutes while idle and while away (desktop alerts come from these
 * events), and at once on coming back when a read is due. The list is read only when that read returns events. A control
 * plane without the JSON read (404 without an error code, 405, 501) has its
 * list read on the same timer instead. Resolves true when it fell back so.
 */
async function waitOutRefusal(ms: number, signal: AbortSignal, reads: RefusalReads): Promise<boolean> {
	let listOnly = false;
	let reading = false;
	// A read still under way when the wait ends is dropped: the stream delivers those events again.
	const waiting = new AbortController();
	const during = AbortSignal.any([signal, waiting.signal]);
	const read = async () => {
		const after = listOnly ? undefined : reads.cursor();
		if (after === undefined) {
			reads.readList();
			return;
		}
		try {
			const page = await reads.readEvents(after, during);
			if (!during.aborted && page.items.length > 0) reads.onEvents(page.items);
		} catch (error) {
			if (during.aborted || !cloudInboxUnavailable(error)) return;
			listOnly = true;
			reads.readList();
		}
	};
	const stop = subscribeCloudTicker(reads.key, REFUSED_EVENTS_READ_MS, () => {
		// A read still under way is not started again.
		if (reading || during.aborted) return;
		reading = true;
		void read().finally(() => { reading = false; });
	}, { whileAway: true });
	try {
		await pause(ms, signal);
	} finally {
		stop();
		waiting.abort();
	}
	return listOnly;
}

const newestSequence = (events: readonly CloudCpNotificationEvent[], after: number): number =>
	events.reduce((newest, event) => Math.max(newest, event.sequence), after);

/**
 * Reads the queries under `keys` again on request, coalesced: at most one read
 * in flight, each starting at least REFRESH_MIN_GAP_MS after the one before,
 * and one more read after it for every request made while it ran or waited, or
 * when it joined a read that was already under way.
 * A burst of requests (a stream's replay, a run of hints) is then one read and
 * one trailing read, not one read per request. invalidateQueries runs with
 * cancelRefetch false, so it joins a read already under way: the default starts
 * a new request each time while the old one goes on (the list reads do not
 * consume the abort signal, so nothing stops them).
 */
function coalescedRefresh(queryClient: QueryClient, keys: readonly QueryKey[], signal: AbortSignal): () => void {
	let running = false;
	let pending = false;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let lastStart = Number.NEGATIVE_INFINITY;
	const start = () => {
		timer = undefined;
		if (signal.aborted) return;
		running = true;
		// A read someone else began (a mount, the window's focus) may have been
		// answered before what this refresh is for, so joining it owes one more.
		pending = keys.some((queryKey) => queryClient.isFetching({ queryKey }) > 0);
		lastStart = Date.now();
		void Promise.allSettled(keys.map((queryKey) => queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false }))).finally(() => {
			running = false;
			if (pending) request();
		});
	};
	const request = () => {
		if (signal.aborted) return;
		pending = true;
		if (running || timer !== undefined) return;
		const wait = lastStart + REFRESH_MIN_GAP_MS - Date.now();
		if (wait > 0) timer = setTimeout(start, wait);
		else start();
	};
	signal.addEventListener("abort", () => { if (timer !== undefined) clearTimeout(timer); }, { once: true });
	return request;
}

/**
 * Calls `refresh` for each hint whose event it has not heard yet: the control
 * plane may deliver one hint on every open terminal socket. Returns the unsubscribe.
 */
function subscribeHintsOnce(refresh: () => void): () => void {
	const seen = new Set<string>();
	return subscribeCloudNotificationHints((hint: CloudNotificationHint) => {
		if (seen.has(hint.eventId)) return;
		seen.add(hint.eventId);
		if (seen.size > MAX_SEEN_HINTS) seen.delete(seen.values().next().value as string);
		refresh();
	});
}

/**
 * Keeps the inbox live from the caller's /me stream. Every connection names
 * where to start: after the newest event this loop heard, or before it heard
 * one, after the sequence of a fresh inbox read, so it carries only events
 * newer than what the list shows. It never opens without one: the control
 * plane would replay every past event. Every event it delivers is published
 * for desktop alerts and for prefetching the session a mention points at; one
 * from before the connection as its row is now (publishLate). The
 * list and the views an event touches are read again through coalescedRefresh,
 * so a burst of events or hints is one read of each and one after it. A refused
 * stream waits out its Retry-After, reading the events meanwhile
 * (waitOutRefusal), and resumes after the last one it read.
 */
function useInboxStream(enabled: boolean, client: CloudCpClient, base: string, userId: string, queryClient: QueryClient): void {
	useEffect(() => {
		if (!enabled) return;
		const controller = new AbortController();
		const key = cloudInboxQueryKey(base, userId);
		// The control plane owns the authoritative list, unread count, and
		// sequence, so a durable event or a pre-durable hint refreshes from the
		// source rather than being patched into the cache.
		const refresh = coalescedRefresh(queryClient, [key], controller.signal);
		const rereadViews = coalescedRefresh(queryClient, [cloudSessionsQueryKey, sharedCloudWorkspacesQueryKey, orchestratorChildrenQueryKey], controller.signal);
		const stopHints = subscribeHintsOnce(refresh);
		// A resolved row leaves the bell at once, before the list is read again.
		const take = (event: CloudCpNotificationEvent) => { if (event.kind === "notification_resolved") resolveInCache(queryClient, key, event.notification); };
		const reread = () => {
			refresh();
			rereadViews();
		};
		const readInbox = (staleTime: number) => queryClient.fetchQuery({
			queryKey: key,
			queryFn: () => probeCloudInbox(base, () => client.listMyNotifications({ status: "all" })),
			staleTime,
		});
		/**
		 * Publishes an event that happened before this app heard of it. It says how
		 * its row was then: someone may have resolved or read it since, and nothing
		 * should alert for that, so the row goes out as an inbox read from after
		 * `since` shows it. The events of one replay share that read, which joins the
		 * one they asked for. Without an answer the row goes out as it came.
		 */
		const publishLate = async (event: CloudCpNotificationEvent, since: number) => {
			let notification = event.notification;
			if (event.kind === "notification_created") {
				const page = await readInbox(Math.max(0, Date.now() - since)).catch(() => undefined);
				const row = page?.items.find((item) => item.id === notification.id);
				if (row) notification = { ...notification, status: row.status, resolvedAt: row.resolvedAt };
			}
			if (!controller.signal.aborted) publishLiveCloudNotificationEvent({ ...event, notification });
		};
		const run = async () => {
			let delay = STREAM_RETRY_MS;
			// The newest event heard, over the stream or while a refused one waited:
			// the next connection resumes there, without reading the list for a cursor.
			let lastSeen: number | undefined;
			while (!controller.signal.aborted) {
				let after = lastSeen;
				if (after === undefined) {
					try {
						after = (await readInbox(STREAM_CURSOR_MAX_AGE_MS)).latestSequence;
					} catch {
						// Read again after the pause below.
					}
				}
				if (controller.signal.aborted) return;
				let failed = after === undefined;
				let refusedFor = 0;
				if (after !== undefined) {
					const from = after;
					const openedAt = Date.now();
					await subscribeMyNotificationEventsBridged({
						baseUrl: base,
						after: from,
						signal: controller.signal,
						onEvent: (event) => {
							lastSeen = Math.max(lastSeen ?? from, event.sequence);
							take(event);
							reread();
							// A connection that resumes first delivers what happened while there was none.
							if (Date.parse(event.createdAt) < openedAt) void publishLate(event, openedAt);
							else publishLiveCloudNotificationEvent(event);
						},
						onError: (error) => { failed = true; refusedFor = refusedForMs(error); },
					});
				}
				if (controller.signal.aborted) return;
				refresh();
				delay = failed ? Math.min(delay * 2, STREAM_RETRY_MAX_MS) : STREAM_RETRY_MS;
				// +-20%, so apps that lost the stream together do not come back together;
				// a refused stream waits out its Retry-After as well.
				const wait = Math.max(jitteredMs(delay), refusedFor);
				if (refusedFor === 0 || after === undefined) {
					await pause(wait, controller.signal);
					continue;
				}
				let cursor = lastSeen ?? after;
				const viaList = await waitOutRefusal(wait, controller.signal, {
					key: `cloud-notification-events|${base}|me`,
					cursor: () => cursor,
					readEvents: (from, signal) => client.listMyNotificationEvents(from, { signal }),
					onEvents: (events) => {
						cursor = newestSequence(events, cursor);
						for (const event of events) take(event);
						reread();
						const readAt = Date.now();
						for (const event of events) void publishLate(event, readAt);
					},
					readList: refresh,
				});
				// After list reads alone the cursor is stale: the next connection reads the list for one.
				lastSeen = viaList ? undefined : cursor;
			}
		};
		void run();
		return () => { stopHints(); controller.abort(); };
	}, [base, client, enabled, queryClient, userId]);
}

/**
 * The active organization's stream, on a control plane from before mentions.
 * As the /me stream, every connection names where to start: after the newest
 * event heard, or before one, after the sequence of a list read. Without one
 * (the read failed, or the list carries no sequence) it opens nothing and tries
 * again after a pause that doubles while it keeps failing. A refused one waits
 * as the /me stream does. Reads go through coalescedRefresh.
 */
function useLegacyStream(enabled: boolean, client: CloudCpClient, base: string, orgId: string, userId: string, status: "all" | "unread" | "read", queryClient: QueryClient): void {
	useEffect(() => {
		if (!enabled) return;
		const notificationsKey = cloudNotificationsQueryKey(base, orgId, userId, status);
		const controller = new AbortController();
		// The control plane owns the authoritative list, unread count, and sequence
		// (all paginated/server-computed), so a durable event or a pre-durable hint
		// refreshes from the source rather than being patched into the cache, which
		// would drift the unread badge and can't render a hint that carries no
		// title/body. A hint arrives over the terminal WebSocket before the durable
		// inbox row commits, so it acts as a low-latency refetch trigger; REST/SSE
		// remain the recovery source after a reconnect.
		const refresh = coalescedRefresh(queryClient, [notificationsKey], controller.signal);
		const rereadViews = coalescedRefresh(queryClient, [cloudSessionsQueryKey, orchestratorChildrenQueryKey], controller.signal);
		const reread = () => {
			refresh();
			rereadViews();
		};
		const stopHints = subscribeHintsOnce(refresh);
		let after: number | undefined;
		const reconnect = async () => {
			let delay = STREAM_RETRY_MS;
			while (!controller.signal.aborted) {
				if (after === undefined) {
					try {
						const page = await queryClient.fetchQuery({
							queryKey: notificationsKey,
							queryFn: () => client.listNotifications(orgId, { status }),
							staleTime: STREAM_CURSOR_MAX_AGE_MS,
						});
						if (typeof page.latestSequence === "number") after = page.latestSequence;
					} catch {
						// Read again after the pause below.
					}
					if (controller.signal.aborted) return;
				}
				let failed = after === undefined;
				let refusedFor = 0;
				if (after !== undefined) {
					await subscribeNotificationEventsBridged({ baseUrl: base, orgId, after, signal: controller.signal, onEvent: (event) => {
						after = Math.max(after ?? 0, event.sequence);
						reread();
					}, onError: (error) => { failed = true; refusedFor = refusedForMs(error); } });
				}
				if (controller.signal.aborted) return;
				refresh();
				delay = failed ? Math.min(delay * 2, STREAM_RETRY_MAX_MS) : STREAM_RETRY_MS;
				const wait = Math.max(jitteredMs(delay), refusedFor);
				if (refusedFor === 0) {
					await pause(wait, controller.signal);
					continue;
				}
				await waitOutRefusal(wait, controller.signal, {
					key: `cloud-notification-events|${base}|org|${orgId}`,
					cursor: () => after,
					readEvents: (from, signal) => client.listNotificationEvents(orgId, from, { signal }),
					onEvents: (events) => {
						after = newestSequence(events, after ?? 0);
						reread();
					},
					readList: refresh,
				});
			}
		};
		void reconnect();
		return () => { stopHints(); controller.abort(); };
	}, [base, client, enabled, orgId, queryClient, status, userId]);
}

/**
 * `before` hides every row created at or before it (clear all). `ids` holds
 * per-row markers: the row's server `updatedAt` when it was cleared, or null
 * for a row that was re-raised after a clear and must stay visible.
 */
export type CloudClears = { before: number; ids: Record<string, number | null> };
type CloudNotificationRow = { id: string; createdAt: string; updatedAt: string; status: "unread" | "read" };

// Keep the most recent per-row markers; older rows fall under the clear-all
// cutoff anyway. Capped so the stored map cannot grow without bound.
const MAX_CLEARED_IDS = 200;
const clearListeners = new Set<() => void>();
const clearStorageKey = (base: string, orgId: string, userId: string) =>
	`ao.cloudNotifications.cleared:${base}:${orgId}:${userId}`;

const timestamp = (value: string) => Date.parse(value) || 0;

function clearMarker(item: CloudNotificationRow, clears: CloudClears): number | null | undefined {
	if (item.id in clears.ids) return clears.ids[item.id];
	return timestamp(item.createdAt) <= clears.before ? clears.before : undefined;
}

function isRevived(item: CloudNotificationRow, clears: CloudClears): boolean {
	const marker = clearMarker(item, clears);
	return typeof marker === "number" && item.status === "unread" && timestamp(item.updatedAt) > marker;
}

export function isCleared(item: CloudNotificationRow, clears: CloudClears): boolean {
	const marker = clearMarker(item, clears);
	if (marker === undefined || marker === null) return false;
	return !isRevived(item, clears);
}

function ignoreAlreadyRead(error: unknown) {
	if (error instanceof CloudCpError && error.status === 404) return;
	throw error;
}

function subscribeClears(listener: () => void) {
	clearListeners.add(listener);
	return () => { clearListeners.delete(listener); };
}

function readClearsRaw(storageKey: string): string {
	try {
		return window.localStorage.getItem(storageKey) ?? "";
	} catch {
		return "";
	}
}

function parseClears(raw: string): CloudClears {
	try {
		const parsed = JSON.parse(raw) as Partial<CloudClears>;
		return {
			before: typeof parsed.before === "number" ? parsed.before : 0,
			ids: parsed.ids && typeof parsed.ids === "object" ? parsed.ids : {},
		};
	} catch {
		return { before: 0, ids: {} };
	}
}

function writeClears(storageKey: string, clears: CloudClears) {
	const rank = (marker: number | null) => (marker === null ? Number.POSITIVE_INFINITY : marker);
	const ids = Object.entries(clears.ids)
		.sort(([, a], [, b]) => rank(b) - rank(a))
		.slice(0, MAX_CLEARED_IDS);
	restoreClears(storageKey, JSON.stringify({ before: clears.before, ids: Object.fromEntries(ids) }));
}

function restoreClears(storageKey: string, raw: string) {
	try {
		if (raw === "") window.localStorage.removeItem(storageKey);
		else window.localStorage.setItem(storageKey, raw);
	} catch {
		// Storage unavailable: rows stay visible but are still marked read.
	}
	for (const listener of clearListeners) listener();
}
