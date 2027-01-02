import { hashKey, notifyManager, type QueryCacheNotifyEvent, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { aoBridge } from "./bridge";
import { eventStreamBaseUrl, getApiBaseUrl, hasTrustedApiBaseUrl, subscribeApiBaseUrl } from "./api-client";
import { sessionUiKey } from "./hosts";
import { requestRemoteHostCheck } from "../hooks/useRemoteHosts";
import { getEventsConnectionState, remoteEventsConnected, setRemoteEventsConnected, setEventsConnectionState } from "./events-connection";
import { computeSseRetryDelayMs } from "./sse-backoff";
import { agentAccountsQueryKeyFor, refreshAccountQueries } from "./account-queries";
import { workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { keptArtifactsQueryKey } from "../hooks/useKeptArtifacts";
import { sessionFoldersQueryKey } from "../hooks/useSessionFolders";
import { sessionScmSummaryQueryKey, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import { samePRUrl } from "./pr-display";
import type { WorkspaceSummary } from "../types/workspace";
import { applyConversationRows, applyLiveChatDelta, clearLiveChatDeltas, conversationConfigOptionsQueryKey, conversationControllerState, conversationQueryKey, conversationQueryRoot, type ConversationRowsFrame, conversationRowsHave, forgetRemoteConversationRereads, isLocalConversationRefreshing, keepConversationRowsSentFor, keepsConversationCached, type LiveChatDelta, LOCAL_INITIAL_PAGE_SIZE, OUTPUT_LIMIT, provideRemoteChatsKeptCurrent, readConversationConfigOptionsNow, refreshLocalConversationOnce, refreshLocalConversationTail, refreshRemoteConversationOnce, REMOTE_LIVE_PAGE_SIZE, REMOTE_OUTPUT_LIMIT, remoteConversationReading } from "../hooks/useConversation";
import {
	reviewerConversationQueryKey,
	reviewerConversationQueryRoot,
} from "../hooks/useReviewerConversation";
import { sessionReviewsQueryKey } from "./session-reviews";
import { sessionUsageQueryRoot } from "../hooks/useSessionUsageSummaries";
import { backgroundTasksQueryRoot, type BackgroundTaskReading } from "../hooks/useBackgroundTasks";
import { editorHandoffQueryKey, editorHandoffQueryRoot } from "../hooks/useEditorHandoff";
import { shellTerminalsQueryKey, shellTerminalsQueryKeyForHost } from "../hooks/useShellTerminals";
import { baseUrlForHost, connectedHosts, subscribeConnectedHosts } from "./host-clients";
import { probeRemoteSse } from "./remote-sse-probe";
import { followBotLastMessages } from "./bot-last-message-live";
import { persistLocalChats } from "./local-chat-cache";
import { persistRemoteCache } from "./remote-chat-cache";
import { idOnlySessionUpdate as isIdOnlySessionUpdate, sessionUpdateRefreshesChat } from "../../../../packages/shared/chat/conversation-refresh";

export type EventTransport = {
	connect: () => () => void;
};

const INVALIDATE_WINDOW_MS = 150;
// A session_updated that carries only the session id comes from usage
// bookkeeping (rarely an agent switch, cleanup fact or reported PR) and cannot
// say whether the board changed. During long agent runs these arrive faster than
// the window above and refetched the whole workspace every window for hours
// (#6763), so they refresh it at most once per this interval.
const ID_ONLY_WORKSPACE_REFRESH_MS = 5_000;
// The daemon writes a heartbeat frame every 10 s (backend/internal/httpd/events.go).
// A stream that goes this long without any frame has stopped delivering, whatever
// the browser reports: open chats then sat on "Thinking" with no text until the
// user interrupted, because nothing else reopened it. Checked this often.
export const EVENT_STREAM_STALL_MS = 35_000;
const EVENT_STREAM_STALL_CHECK_MS = 5_000;
// EventSource.CLOSED, referenced numerically so test stubs without the static
// constants still work.
const EVENTSOURCE_CLOSED = 2;
const parseChatRowsFrame = (event: Event): ConversationRowsFrame | undefined => {
	try {
		const frame = JSON.parse(String((event as MessageEvent).data)) as ConversationRowsFrame | undefined;
		return typeof frame?.sessionId === "string" ? frame : undefined;
	} catch {
		return undefined;
	}
};
const readyChatSessions = (event: Event): Set<string> | undefined => {
	try {
		const ready = JSON.parse(String((event as MessageEvent).data)) as { sessions?: unknown };
		return new Set(Array.isArray(ready.sessions) ? ready.sessions.filter((id): id is string => typeof id === "string") : []);
	} catch {
		return undefined;
	}
};

// CDC event types the daemon pushes over the SSE stream (see
// backend/internal/cdc/event.go). The SSE writer tags each frame with
// `event: <type>`, so named events bypass EventSource.onmessage and must be
// subscribed explicitly. Every one of these can change the project/session list
// the sidebar renders, so they all trigger a (batched) workspace refetch.
const CDC_EVENT_TYPES = [
	"session_created",
	"session_updated",
	"pr_created",
	"pr_updated",
	"pr_check_recorded",
	"pr_session_changed",
	"pr_review_thread_added",
	"pr_review_thread_resolved",
	"review_run_created",
	"review_run_updated",
] as const;
// The live page size a stream that names none gets (chat_rows.go), so the URL can leave it out.
const CHAT_ROWS_DEFAULT_PAGE_SIZE = 30;
// A remote stream also routes its own frames: the first one says whether the
// host pushes chat rows (backend/internal/httpd/chat_rows.go), and every one
// carries the event id a planned reopen resumes from.
const REMOTE_EVENT_TYPES = [...CDC_EVENT_TYPES, "background_tasks_changed", "cursor", "heartbeat", "chat_rows_ready", "chat_rows"] as const;
// The most chats one stream follows (the daemon's own cap), how long a closed
// chat stays followed in case it opens again, and how long a change in the open
// chats waits before the stream reopens to follow them. The local stream follows
// local chats by the same rules.
const REMOTE_FOLLOWED_CHATS_MAX = 8;
const REMOTE_FOLLOW_GRACE_MS = 2 * 60_000;
/** How long after a reconnect a pushed chat waits for its sync frame before it is read. */
const REMOTE_SYNC_DEADLINE_MS = 10_000;
const REMOTE_FOLLOW_DEBOUNCE_MS = 300;
// The daemon writes a heartbeat every 10 s, so a remote stream that has
// delivered nothing for this long may have stalled: the chats it follows are no
// longer known to be current and read what changed when they open.
const REMOTE_STREAM_QUIET_MS = 25_000;

/** A change to a session's own chat, or to what the session is doing; not a reviewer's. */
const isChatNotice = (type: unknown, payload: { conversationId?: unknown; activity?: unknown; reviewId?: unknown; reviewSurface?: unknown }): boolean =>
	type === "session_updated" && payload.reviewId === undefined && payload.reviewSurface === undefined &&
	(typeof payload.conversationId === "string" || typeof payload.activity === "string");

const workspaceQueryHash = hashKey(workspaceQueryKey);

/** The projects and sessions a workspace list names, to notice one leaving. */
function listedWorkspaceIds(data: unknown): { projects: Set<string>; sessions: Set<string> } | undefined {
	if (!Array.isArray(data)) return undefined;
	const projects = new Set<string>();
	const sessions = new Set<string>();
	for (const project of data as WorkspaceSummary[]) {
		projects.add(project.id);
		for (const session of project.sessions ?? []) sessions.add(session.id);
	}
	return { projects, sessions };
}

function isLiveChatDelta(value: unknown): value is LiveChatDelta {
	if (typeof value !== "object" || value === null) return false;
	const v = value as Record<string, unknown>;
	return (
		typeof v.sessionId === "string" &&
		v.sessionId.length > 0 &&
		typeof v.conversationId === "string" &&
		v.conversationId.length > 0 &&
		typeof v.messageId === "string" &&
		v.messageId.length > 0 &&
		typeof v.sequence === "number" &&
		typeof v.revision === "number" &&
		typeof v.delta === "string" &&
		typeof v.streaming === "boolean" &&
		typeof v.createdAt === "string" &&
		(v.branchId === undefined || typeof v.branchId === "string") &&
		(v.turnId === undefined || typeof v.turnId === "string")
	);
}

/**
 * Wires live server state into the TanStack Query cache. Three sources feed it:
 *   - daemon lifecycle over Electron IPC (coming up/down changes session availability)
 *   - each connected daemon's CDC stream over SSE (project/session/PR changes)
 *   - the Codex account stream over SSE (account, capacity, and switch state)
 * Lifecycle and CDC events invalidate the owning host's cache; durable per-session
 * updates also refresh editor-handoff readiness. Invalidations are batched
 * because a single user action can emit a burst of CDC events.
 */
export function createEventTransport(queryClient: QueryClient): EventTransport {
	return {
		connect() {
			let healthAttempt = 0;
			let connectedOnce = false;
			let refreshTimer: ReturnType<typeof setTimeout> | undefined;
			let conversationRefreshTimer: ReturnType<typeof setTimeout> | undefined;
			const pendingConversationSessions = new Set<string>();
			const pendingTurnSettingsSessions = new Set<string>();
			const pendingTaskSessions = new Set<string>();
			const pendingReviewerConversations = new Set<string>();
			const pendingReviewSessions = new Set<string>();
			const pendingInterfaceTransitionSessions = new Set<string>();
			const pendingEditorHandoffSessions = new Set<string>();
			const pendingModelCatalogScopes = new Map<string, { agentId: string; projectId: string }>();
			let workspaceInvalidationPending = false;
			// Each board card has its own PR summary query, so an event refreshes only
			// the summaries of the sessions it names.
			const pendingPRSummarySessions = new Set<string>();
			// An event that names no session, a malformed one, or a lifecycle refresh
			// (whose gap may hide anything) refreshes every summary and what deleted
			// sessions kept.
			let allPRSummariesInvalidationPending = false;
			let shellTerminalsInvalidationPending = false;
			let sessionFoldersInvalidationPending = false;
			let backgroundMembershipInvalidationPending = false;
			let allConversationsInvalidationPending = false;
			let allEditorHandoffsInvalidationPending = false;
			// Reviews, interface transitions and model catalogs are otherwise only
			// refreshed by their own events. A fresh stream starts at the newest event,
			// so a lifecycle refresh must cover whatever changed in the gap.
			let allEventScopedCachesInvalidationPending = false;
			// An id-only update waits here until the workspace is a full
			// ID_ONLY_WORKSPACE_REFRESH_MS old; any workspace refresh covers it.
			let idOnlyWorkspaceRefreshPending = false;
			let idOnlyWorkspaceTimer: ReturnType<typeof setTimeout> | undefined;
			let lastWorkspaceRefreshAt = Number.NEGATIVE_INFINITY;
			let retryTimer: ReturnType<typeof setTimeout> | undefined;
			let source: EventSource | undefined;
			let sourceBaseUrl: string | undefined;
			// When the current local stream last delivered a frame (or was created), on the
			// monotonic clock so a wall-clock change cannot disarm the check, and whether
			// this daemon has shown it sends heartbeats. A daemon from before the
			// heartbeat is never judged stalled, so an idle stream to it is left alone.
			let lastFrameAt = 0;
			let heartbeatBaseUrl: string | undefined;
			// Base URL of a daemon that rejected ?after=latest (built before the cursor
			// existed). Its stream connects without one, replaying history as before.
			let cursorUnsupportedBaseUrl: string | undefined;
			const probeCursorSupport = (baseUrl: string, url: string) => {
				const controller = new AbortController();
				void fetch(url, { signal: controller.signal })
					.then((response) => {
						if (response.status === 400) cursorUnsupportedBaseUrl = baseUrl;
					})
					.catch(() => undefined)
					// A supporting daemon answers with an open stream; do not keep it.
					.finally(() => controller.abort());
			};
			const stopPersistingRemoteCache = persistRemoteCache(queryClient);
			const stopPersistingLocalChats = persistLocalChats(queryClient);
			let disposed = false;
			// One remote stream: the chats it asked for, whether its first frame has
			// arrived, and the chats it pushes rows for (set only by a ready first
			// frame; a chat it stopped following leaves it). `current` holds the
			// pushed chats whose last frame applied with nothing left to read, and
			// `lastFrameAt` when the stream last delivered anything. A stream that
			// replaced a failed one reads the gap again once its first frame arrives
			// (`catchUp`), except the chats it pushes, which wait for their sync
			// frames (`awaitingSync`).
			type RemoteStream = {
				requested: string[];
				sawFirst: boolean;
				pushed?: Set<string>;
				current: Set<string>;
				lastFrameAt: number;
				catchUp?: boolean;
				awaitingSync?: Set<string>;
			};
			type RemoteConnection = {
				base: string;
				close?: () => void;
				pollTimer?: ReturnType<typeof setInterval>;
				lastRefreshAt: number;
				lastEventFlushAt: number;
				idOnlyTimer?: ReturnType<typeof setTimeout>;
				flushTimer?: ReturnType<typeof setTimeout>;
				// Stream failures since it last delivered a frame, and the pending reopen.
				failures: number;
				reopenTimer?: ReturnType<typeof setTimeout>;
				// Reads the chats whose sync has not arrived REMOTE_SYNC_DEADLINE_MS after a reconnect.
				syncTimer?: ReturnType<typeof setTimeout>;
				stream?: RemoteStream;
				// The last event id any of its streams delivered, which a planned reopen resumes from.
				lastEventId?: string;
				// When each chat the stream followed closed, kept for REMOTE_FOLLOW_GRACE_MS.
				closedAt: Map<string, number>;
				graceTimers: Set<ReturnType<typeof setTimeout>>;
				planTimer?: ReturnType<typeof setTimeout>;
				planFollow?: () => void;
			};
			const remoteSources = new Map<string, RemoteConnection>();
			// A followed chat is current while the stream that pushes its rows is
			// still delivering, with no failure or reopen pending, and applied its
			// last frame with nothing left to read. Opening one then reads nothing.
			const stopProvidingKeptCurrent = provideRemoteChatsKeptCurrent(queryClient, (sessionId, hostId) => {
				const connection = remoteSources.get(hostId);
				const stream = connection?.stream;
				return Boolean(
					!disposed && connection && stream?.pushed?.has(sessionId) && stream.current.has(sessionId) &&
					connection.pollTimer === undefined && connection.reopenTimer === undefined &&
					performance.now() - stream.lastFrameAt < REMOTE_STREAM_QUIET_MS,
				);
			});
			const stopRemoteTimers = (connection: RemoteConnection) => {
				if (connection.planTimer !== undefined) clearTimeout(connection.planTimer);
				if (connection.reopenTimer !== undefined) clearTimeout(connection.reopenTimer);
				if (connection.syncTimer !== undefined) clearTimeout(connection.syncTimer);
				connection.syncTimer = undefined;
				for (const timer of connection.graceTimers) clearTimeout(timer);
				connection.graceTimers.clear();
			};
			// The chats a host's stream should follow: the open ones, then those closed
			// within the grace period, up to the daemon's cap.
			const followedChats = (prefix: readonly unknown[], closedAt: Map<string, number>): string[] => {
				const chats: string[] = [];
				for (const query of queryClient.getQueryCache().findAll({ queryKey: prefix, type: "active" })) {
					const sessionId = query.queryKey[prefix.length];
					if (query.queryKey.length === prefix.length + 1 && typeof sessionId === "string" && !chats.includes(sessionId) && chats.length < REMOTE_FOLLOWED_CHATS_MAX) chats.push(sessionId);
				}
				const now = Date.now();
				for (const [sessionId, at] of closedAt) {
					if (now - at >= REMOTE_FOLLOW_GRACE_MS) closedAt.delete(sessionId);
					else if (!chats.includes(sessionId) && chats.length < REMOTE_FOLLOWED_CHATS_MAX) chats.push(sessionId);
				}
				return chats;
			};
			const followedRemoteChats = (hostId: string, connection: RemoteConnection): string[] => followedChats(["remote-conversation", hostId], connection.closedAt);
			const remoteEventsUrl = (hostId: string, base: string, after: string, chats: string[]) => {
				// chatAppend: a changed row may come as a patch of the copy the stream last sent.
				const query = new URLSearchParams({ after, chatRows: "1", chatAppend: "1", outputLimit: String(REMOTE_OUTPUT_LIMIT) });
				if (REMOTE_LIVE_PAGE_SIZE !== CHAT_ROWS_DEFAULT_PAGE_SIZE) query.set("chatPageSize", String(REMOTE_LIVE_PAGE_SIZE));
				if (chats.length) query.set("chatSessions", chats.join(","));
				const have = chats.flatMap((sessionId) => conversationRowsHave(queryClient, sessionId, hostId) ?? []);
				if (have.length) query.set("chatHave", have.join(","));
				return `${base.replace(/\/+$/, "")}/api/v1/events?${query}`;
			};
			// A chat opening or closing changes what a host's stream should follow.
			const stopWatchingRemoteChats = queryClient.getQueryCache().subscribe((event) => {
				if (event.type !== "observerAdded" && event.type !== "observerRemoved") return;
				const [root, hostId, sessionId] = event.query.queryKey;
				if (root !== "remote-conversation" || typeof hostId !== "string" || typeof sessionId !== "string") return;
				const connection = remoteSources.get(hostId);
				if (!connection) return;
				if (event.query.isActive()) {
					connection.closedAt.delete(sessionId);
				} else if (event.type === "observerRemoved" && connection.stream?.requested.includes(sessionId)) {
					connection.closedAt.set(sessionId, Date.now());
					const timer = setTimeout(() => {
						connection.graceTimers.delete(timer);
						connection.planFollow?.();
					}, REMOTE_FOLLOW_GRACE_MS);
					connection.graceTimers.add(timer);
				}
				connection.planFollow?.();
			});
			// The local stream follows open local chats the same way: the chats it asked
			// for, and the ones it pushes rows for (set only by a ready first frame).
			type LocalStream = { requested: string[]; sawFirst: boolean; pushed?: Set<string> };
			let localStream: LocalStream | undefined;
			// The last event id the local stream delivered, which a planned reopen resumes from.
			let localLastEventId: string | undefined;
			const localClosedAt = new Map<string, number>();
			const localGraceTimers = new Set<ReturnType<typeof setTimeout>>();
			let localPlanTimer: ReturnType<typeof setTimeout> | undefined;
			const followedLocalChats = () => followedChats(conversationQueryRoot, localClosedAt);
			const localEventsUrl = (streamUrl: string, after: string, chats: string[]) => {
				// chatAppend: a changed row may come as a patch of the copy the stream last sent.
				const query = new URLSearchParams({ after, chatRows: "1", chatAppend: "1", outputLimit: String(OUTPUT_LIMIT), deltas: "1" });
				if (LOCAL_INITIAL_PAGE_SIZE !== CHAT_ROWS_DEFAULT_PAGE_SIZE) query.set("chatPageSize", String(LOCAL_INITIAL_PAGE_SIZE));
				if (chats.length) query.set("chatSessions", chats.join(","));
				const have = chats.flatMap((sessionId) => conversationRowsHave(queryClient, sessionId) ?? []);
				if (have.length) query.set("chatHave", have.join(","));
				return `${streamUrl}?${query}`;
			};
			const stopWatchingLocalChats = queryClient.getQueryCache().subscribe((event) => {
				if (event.type !== "observerAdded" && event.type !== "observerRemoved") return;
				const [root, sessionId] = event.query.queryKey;
				if (root !== conversationQueryRoot[0] || event.query.queryKey.length !== 2 || typeof sessionId !== "string") return;
				if (event.query.isActive()) {
					localClosedAt.delete(sessionId);
				} else if (event.type === "observerRemoved" && localStream?.requested.includes(sessionId)) {
					localClosedAt.set(sessionId, Date.now());
					const timer = setTimeout(() => {
						localGraceTimers.delete(timer);
						planLocalFollow();
					}, REMOTE_FOLLOW_GRACE_MS);
					localGraceTimers.add(timer);
				}
				planLocalFollow();
			});
			// Only a chat someone is looking at is read over the tunnel. A closed one
			// reads what changed when it opens again.
			const refreshOpenRemoteChat = (hostId: string, sessionId: string) => {
				if (disposed || !baseUrlForHost(hostId)) return;
				if (!queryClient.getQueryCache().find({ queryKey: conversationQueryKey(sessionId, hostId), type: "active" })) return;
				refreshRemoteConversationOnce(queryClient, sessionId, hostId);
			};
			// `skip` names chats a new stream brings up to date with its own frames.
			const refreshOpenRemoteChats = (hostId: string, skip?: ReadonlySet<string>) => {
				for (const query of queryClient.getQueryCache().findAll({ queryKey: ["remote-conversation", hostId], type: "active" })) {
					const sessionId = query.queryKey[2];
					if (typeof sessionId === "string" && !skip?.has(sessionId)) refreshRemoteConversationOnce(queryClient, sessionId, hostId);
				}
			};
			// Do not repeatedly cancel a slow fetch under continuous CDC traffic. A
			// key receives at most one in-flight refresh and one queued catch-up.
			const refreshes = new Map<string, { dirty: boolean }>();
			const invalidate = (queryKey: QueryKey) => {
				if (disposed) return;
				const key = JSON.stringify(queryKey);
				const running = refreshes.get(key);
				if (running) {
					running.dirty = true;
					return;
				}
				// A fetch from polling/mounting may already predate this event. Wait
				// for it, then refresh once so joining its promise cannot lose the event.
				const state = { dirty: queryClient.isFetching({ queryKey, type: "active" }) > 0 };
				// An inactive Chat hover prefetch cannot refresh itself after this event.
				// Cancel it without interrupting unrelated imperative queries.
				if (queryKey[0] === conversationQueryRoot[0] && queryClient.isFetching({ queryKey, type: "inactive" }) > 0) {
					void queryClient.cancelQueries({ queryKey, type: "inactive" });
				}
				refreshes.set(key, state);
				const settled = () => {
					refreshes.delete(key);
					if (state.dirty && !disposed) invalidate(queryKey);
				};
				void queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false }).then(settled, settled);
			};
			// An open local chat with nothing loading reads only the rows that can still
			// change, as a remote chat does, so a streaming turn stops refetching the
			// whole history on every event. A closed chat, one still loading, and every
			// tail that cannot be merged take the full invalidation above. Both share the
			// one-in-flight, one-catch-up bookkeeping.
			const refreshLocalChat = (sessionId: string) => {
				if (disposed) return;
				const queryKey = conversationQueryKey(sessionId);
				const key = JSON.stringify(queryKey);
				const running = refreshes.get(key);
				if (running) {
					running.dirty = true;
					return;
				}
				const query = queryClient.getQueryCache().find({ queryKey, exact: true });
				const isActive = query !== undefined && typeof query.getObserversCount === "function"
					? query.getObserversCount() > 0
					: Boolean(queryClient.getQueryCache().find({ queryKey, type: "active" }));
				if (!isActive) {
					// An event during the catch-up marks it, so the read goes round once more.
					if (query?.state.data !== undefined && keepsConversationCached(queryClient, sessionId)) {
						if (isLocalConversationRefreshing(queryClient, sessionId)) query.invalidate();
						else refreshLocalConversationOnce(queryClient, sessionId);
						return;
					}
					if (query && typeof query.getObserversCount === "function" && query.state.isInvalidated && query.state.fetchStatus !== "fetching") {
						return;
					}
					invalidate(queryKey);
					return;
				}
				if (queryClient.isFetching({ queryKey }) > 0) {
					invalidate(queryKey);
					return;
				}
				const state = { dirty: false };
				refreshes.set(key, state);
				const settled = () => {
					refreshes.delete(key);
					if (state.dirty && !disposed) refreshLocalChat(sessionId);
				};
				void refreshLocalConversationTail(queryClient, sessionId)
					.then((merged) => {
						if (disposed) return undefined;
						// A query fetch that started during the tail read (an older page, a
						// mount) may predate this event, or write back the live page it
						// captured before the merge. Catch up once it has finished.
						if (queryClient.isFetching({ queryKey }) > 0) state.dirty = true;
						if (merged) return undefined;
						return queryClient.invalidateQueries({ queryKey }, { cancelRefetch: false });
					})
					.then(settled, settled);
			};
			const botRows = followBotLastMessages(queryClient, {
				pushesChat: (sessionId, hostId) => Boolean((hostId ? remoteSources.get(hostId)?.stream : localStream)?.pushed?.has(sessionId)),
				delivering: (hostId) => {
					const connection = hostId ? remoteSources.get(hostId) : undefined;
					return hostId ? Boolean(connection && connection.pollTimer === undefined) : getEventsConnectionState() === "connected";
				},
			}, invalidate);
			const refreshAccounts = (hostId?: string) => {
				const queryKey = agentAccountsQueryKeyFor(hostId);
				if (!queryClient.getQueryCache().find({ queryKey, exact: false })) return;
				void refreshAccountQueries(queryClient, {
					queryKey,
					predicate: (query) => query.queryKey.length === queryKey.length || query.queryKey[queryKey.length] === "session",
				});
			};
			const refreshRemoteControls = (hostId: string) => {
				for (const { queryKey } of queryClient.getQueryCache().findAll({ queryKey: ["remote-conversation-config-options", hostId], type: "active" })) {
					if (typeof queryKey[2] === "string" && readConversationConfigOptionsNow(queryClient, queryKey[2], hostId)) invalidate(queryKey);
				}
				const prefix = sessionUiKey("", hostId);
				for (const { queryKey } of queryClient.getQueryCache().findAll({ queryKey: backgroundTasksQueryRoot, type: "active" })) {
					if (typeof queryKey[1] === "string" && queryKey[1].startsWith(prefix)) invalidate(queryKey);
				}
			};
			const refreshRemote = (hostId: string, reconnect = false, pushed?: ReadonlySet<string>) => {
				const connection = remoteSources.get(hostId);
				if (connection) {
					connection.lastRefreshAt = Date.now();
					if (connection.flushTimer !== undefined) {
						clearTimeout(connection.flushTimer);
						connection.flushTimer = undefined;
					}
				}
				notifyManager.batch(() => {
					invalidate(["remote-workspaces", hostId]);
					invalidate(sessionFoldersQueryKey(hostId));
					invalidate(["project", hostId]);
					invalidate(["project-config", hostId]);
					// A reconnect may follow a host restart, which settles stranded rows.
					if (reconnect) forgetRemoteConversationRereads(queryClient, hostId);
					if (reconnect && !pushed?.size) invalidate(["remote-conversation", hostId]);
					// The chats a new stream pushes catch up from its sync frames instead.
					else if (reconnect) {
						for (const query of queryClient.getQueryCache().findAll({ queryKey: ["remote-conversation", hostId] })) {
							const sessionId = query.queryKey[2];
							if (typeof sessionId === "string" && !pushed!.has(sessionId)) invalidate(conversationQueryKey(sessionId, hostId));
						}
					}
					if (reconnect) invalidate(["reviewer-conversation", hostId]);
					if (reconnect) botRows.readAgain(hostId);
					invalidate(["session-scm-summary", hostId]);
					invalidate(["session-reviews", hostId]);
					invalidate(["session-usage", hostId]);
					invalidate(["session-usage", "detail", hostId]);
					invalidate(["session-interface-transition", hostId]);
					invalidate(["agent-readiness", hostId]);
					invalidate(["agent-models", hostId]);
				});
			};
			// Coalesce bursts of remote CDC events with the same leading/trailing
			// window used for local daemon invalidations.
			const scheduleRemoteRefresh = (hostId: string, connection: RemoteConnection) => {
				if (connection.flushTimer !== undefined) return;
				const sinceLast = Date.now() - connection.lastEventFlushAt;
				if (sinceLast < 0 || sinceLast >= INVALIDATE_WINDOW_MS) {
					connection.lastEventFlushAt = Date.now();
					refreshRemote(hostId);
					return;
				}
				connection.flushTimer = setTimeout(() => {
					connection.flushTimer = undefined;
					if (!disposed && remoteSources.get(hostId) === connection) {
						connection.lastEventFlushAt = Date.now();
						refreshRemote(hostId);
					}
				}, INVALIDATE_WINDOW_MS - sinceLast);
			};
			// While the stream is down, poll what the stream would have refreshed.
			const pollRemote = (hostId: string) => {
				refreshRemote(hostId);
				invalidate(["reviewer-conversation", hostId]);
				refreshOpenRemoteChats(hostId);
			};
			// An id-only session update refreshes the host's lists at most once per
			// ID_ONLY_WORKSPACE_REFRESH_MS, as it does for the local daemon.
			const refreshRemoteForIdOnlyUpdate = (hostId: string, connection: RemoteConnection) => {
				const wait = connection.lastRefreshAt + ID_ONLY_WORKSPACE_REFRESH_MS - Date.now();
				if (wait <= 0) {
					refreshRemote(hostId);
					return;
				}
				connection.idOnlyTimer ??= setTimeout(() => {
					connection.idOnlyTimer = undefined;
					if (!disposed && remoteSources.get(hostId) === connection) refreshRemote(hostId);
				}, wait);
			};
			const connectRemote = (hostId: string) => {
				if (disposed) return;
				const base = baseUrlForHost(hostId);
				if (!base) return;
				if (remoteSources.get(hostId)?.base === base) return;
				const connection: RemoteConnection = { base, lastRefreshAt: Number.NEGATIVE_INFINITY, lastEventFlushAt: Number.NEGATIVE_INFINITY, failures: 0, closedAt: new Map(), graceTimers: new Set() };
				remoteSources.set(hostId, connection);
				refreshAccounts(hostId);
				refreshRemote(hostId, true);
				connection.pollTimer = setInterval(() => pollRemote(hostId), 2_000);
				// A planned reopen follows other chats: it resumes after the last event the
				// old stream delivered, so it misses nothing and refreshes nothing.
				// What a stream that replaced a failed one reads again once its first
				// frame says which chats it pushes. Each of those is read only if its
				// sync frame does not apply cleanly.
				const catchUp = (stream: RemoteStream) => {
					if (!stream.catchUp) return;
					stream.catchUp = false;
					refreshRemote(hostId, true, stream.pushed);
					// Only a live-page read (or an applied frame) clears a failed read's
					// alert, and an idle chat has no event to prompt one.
					refreshOpenRemoteChats(hostId, stream.pushed);
					if (!stream.pushed?.size) return;
					stream.awaitingSync = new Set(stream.pushed);
					// Polling is off for these chats, so a stream that stalls before their
					// syncs would leave them unread: past the deadline, read them as before.
					if (connection.syncTimer !== undefined) clearTimeout(connection.syncTimer);
					connection.syncTimer = setTimeout(() => {
						connection.syncTimer = undefined;
						if (disposed || remoteSources.get(hostId) !== connection || connection.stream !== stream || !stream.awaitingSync) return;
						for (const sessionId of stream.awaitingSync) {
							invalidate(conversationQueryKey(sessionId, hostId));
							refreshOpenRemoteChat(hostId, sessionId);
						}
						stream.awaitingSync = undefined;
					}, REMOTE_SYNC_DEADLINE_MS);
				};
				const openStream = (planned = false) => {
					setRemoteEventsConnected(hostId, false);
					const stream: RemoteStream = { requested: followedRemoteChats(hostId, connection), sawFirst: false, current: new Set(), lastFrameAt: performance.now() };
					connection.stream = stream;
					keepConversationRowsSentFor(queryClient, hostId, stream.requested);
					const after = planned && connection.lastEventId ? connection.lastEventId : "latest";
					connection.close = probeRemoteSse(
					remoteEventsUrl(hostId, base, after, stream.requested),
					REMOTE_EVENT_TYPES,
					(event) => {
						if (disposed || remoteSources.get(hostId) !== connection || connection.stream !== stream) return;
						const now = performance.now();
						const resumed = stream.sawFirst && now - stream.lastFrameAt >= REMOTE_STREAM_QUIET_MS;
						stream.lastFrameAt = now;
						const lastEventId = (event as MessageEvent).lastEventId;
						if (lastEventId) connection.lastEventId = lastEventId;
						const first = !stream.sawFirst;
						stream.sawFirst = true;
						if (first && event.type === "chat_rows_ready") {
							try {
								const ready = JSON.parse(String((event as MessageEvent).data)) as { v?: unknown; sessions?: unknown };
								if (ready.v === 1 && Array.isArray(ready.sessions)) stream.pushed = new Set(ready.sessions.filter((id): id is string => typeof id === "string"));
							} catch {
								// An unreadable ready frame pushes nothing.
							}
							if (stream.pushed) connection.planFollow?.();
						}
						if (first) catchUp(stream);
						const recovering = stream.pushed && (resumed || !remoteEventsConnected(hostId));
						if (!document.hidden && (first || recovering)) {
							setRemoteEventsConnected(hostId, Boolean(stream.pushed));
							refreshRemoteControls(hostId);
							if (!first) invalidate(["session-scm-summary", hostId]);
							if (resumed) requestRemoteHostCheck(hostId);
						}
						if (event.type === "chat_rows_ready") return;
						if (event.type === "background_tasks_changed") {
							if (document.hidden) {
								setRemoteEventsConnected(hostId, false);
								return;
							}
							let id: unknown;
							try { id = JSON.parse((event as MessageEvent).data); } catch { return; }
							if (typeof id === "string" && id) invalidate([...backgroundTasksQueryRoot, sessionUiKey(id, hostId)]);
							return;
						}
						if (event.type === "chat_rows") {
							let frame: ConversationRowsFrame | undefined;
							try {
								frame = JSON.parse(String((event as MessageEvent).data)) as ConversationRowsFrame;
							} catch {
								return;
							}
							if (!stream.pushed || typeof frame?.sessionId !== "string" || !stream.pushed.has(frame.sessionId)) return;
							// A chat the daemon stopped following goes back to notices on this stream.
							if (frame.mode === "error") stream.pushed.delete(frame.sessionId);
							applyConversationRows(queryClient, hostId, frame);
							// A frame that could not be applied reads the chat; until a later
							// frame applies cleanly, its cache is not known to be current.
							const clean = queryClient.getQueryData(conversationQueryKey(frame.sessionId, hostId)) !== undefined && !remoteConversationReading(queryClient, frame.sessionId, hostId);
							if (clean) stream.current.add(frame.sessionId);
							else stream.current.delete(frame.sessionId);
							// A chat whose sync after a reconnect did not apply cleanly is read again as before.
							if (stream.awaitingSync?.delete(frame.sessionId) && !clean) {
								invalidate(conversationQueryKey(frame.sessionId, hostId));
								refreshOpenRemoteChat(hostId, frame.sessionId);
							}
							return;
						}
						if (event.type === "cursor" || event.type === "heartbeat") return;
						// The same routing as the local stream: a conversation event refreshes
						// only that chat, and an id-only session update is rate limited.
						let conversationOnly = false;
						let idOnlySessionUpdate = false;
						if ("data" in event) {
							try {
								const decoded = JSON.parse(String((event as MessageEvent).data)) as {
									type?: unknown;
									sessionId?: unknown;
									payload?: { conversationId?: unknown; chatDelta?: unknown; activity?: unknown; reviewId?: unknown; reviewSurface?: unknown; interfaceTransitionId?: unknown; shellTerminalHandleId?: unknown; turnSettings?: unknown; sessionFolders?: unknown };
								};
								const payload = typeof decoded.payload === "object" && decoded.payload !== null ? decoded.payload : undefined;
								const sessionId = typeof decoded.sessionId === "string" && decoded.sessionId ? decoded.sessionId : undefined;
								if (sessionId && payload && isChatNotice(decoded.type, payload)) botRows.notice(sessionId, hostId, payload);
								if (payload?.sessionFolders === true) {
									invalidate(sessionFoldersQueryKey(hostId));
									conversationOnly = true;
								} else if (payload?.reviewSurface === true && sessionId) {
									invalidate(sessionReviewsQueryKey(sessionId, hostId));
									if (typeof payload.reviewId === "string" && payload.reviewId) {
										invalidate(["reviewer-conversation", hostId, payload.reviewId]);
									}
									conversationOnly = true;
								} else if (typeof payload?.reviewId === "string") {
									invalidate(["reviewer-conversation", hostId, payload.reviewId]);
									conversationOnly = typeof payload.conversationId === "string";
								} else if (sessionId && typeof payload?.conversationId === "string") {
									// A chat whose rows the stream pushes learns every change from its frames.
									if (!stream.pushed?.has(sessionId)) refreshOpenRemoteChat(hostId, sessionId);
									if (payload.turnSettings === true && readConversationConfigOptionsNow(queryClient, sessionId, hostId)) invalidate(conversationConfigOptionsQueryKey(sessionId, hostId));
									conversationOnly = true;
								} else if (typeof payload?.shellTerminalHandleId === "string") {
									invalidate(shellTerminalsQueryKeyForHost(hostId));
									conversationOnly = true;
								} else if (decoded.type === "session_updated" && sessionId && typeof payload?.interfaceTransitionId !== "string") {
									idOnlySessionUpdate = isIdOnlySessionUpdate(payload);
									// A chat that is starting or waking leaves "connecting" on a
									// session update (sessionUpdateRefreshesChat); a pushed chat learns it from its frames.
									if (!stream.pushed?.has(sessionId) && sessionUpdateRefreshesChat(payload, conversationControllerState(queryClient, sessionId, hostId))) refreshOpenRemoteChat(hostId, sessionId);
								}
							} catch {
								// A malformed event still refreshes the host's lists below.
							}
						}
						if (conversationOnly) return;
						if (idOnlySessionUpdate) refreshRemoteForIdOnlyUpdate(hostId, connection);
						else scheduleRemoteRefresh(hostId, connection);
					},
					() => {
						if (remoteSources.get(hostId) !== connection || connection.stream !== stream) return;
						if (connection.failures > 0) {
							refreshAccounts(hostId);
							if (!document.hidden) requestRemoteHostCheck(hostId);
						}
						connection.failures = 0;
						if (connection.pollTimer !== undefined) clearInterval(connection.pollTimer);
						connection.pollTimer = undefined;
						// Events in the gap were lost. The frame that verified the stream is
						// handled next, and says which chats it brings up to date itself.
						if (!planned) stream.catchUp = true;
					},
					() => {
						if (remoteSources.get(hostId) !== connection || connection.stream !== stream) return;
						setRemoteEventsConnected(hostId, false);
						if (connection.pollTimer === undefined) connection.pollTimer = setInterval(() => pollRemote(hostId), 2_000);
						refreshRemote(hostId);
						botRows.readAgain(hostId);
						// A host that stays connected never rebuilds its stream, so without a
						// reopen one dropped link would leave it on the 2 s poll for good.
						connection.failures += 1;
						connection.reopenTimer ??= setTimeout(() => {
							connection.reopenTimer = undefined;
							if (!disposed && remoteSources.get(hostId) === connection) openStream();
						}, computeSseRetryDelayMs(connection.failures));
					},
				); };
				// Reopens the stream when the chats it should follow changed, once the
				// open chats settle. Only a delivering stream that pushes rows is worth
				// reopening; until a stream's ready frame, notices keep every chat current.
				connection.planFollow = () => {
					if (connection.planTimer !== undefined) return;
					connection.planTimer = setTimeout(() => {
						connection.planTimer = undefined;
						if (disposed || remoteSources.get(hostId) !== connection) return;
						const stream = connection.stream;
						if (!stream?.pushed || connection.pollTimer !== undefined || connection.reopenTimer !== undefined) return;
						const wanted = followedRemoteChats(hostId, connection);
						if (wanted.length === stream.requested.length && wanted.every((sessionId) => stream.requested.includes(sessionId))) return;
						connection.close?.();
						openStream(true);
					}, REMOTE_FOLLOW_DEBOUNCE_MS);
				};
				openStream();
			};
			const syncRemoteSources = () => {
				const active = new Set(connectedHosts());
				for (const [hostId, connection] of remoteSources) {
					if (active.has(hostId) && connection.base === baseUrlForHost(hostId)) continue;
					connection.close?.();
					if (connection.pollTimer !== undefined) clearInterval(connection.pollTimer);
					if (connection.idOnlyTimer !== undefined) clearTimeout(connection.idOnlyTimer);
					if (connection.flushTimer !== undefined) clearTimeout(connection.flushTimer);
					stopRemoteTimers(connection);
					keepConversationRowsSentFor(queryClient, hostId, []);
					setRemoteEventsConnected(hostId, false);
					remoteSources.delete(hostId);
				}
				for (const hostId of active) connectRemote(hostId);
			};
			// The scheduled flush body. Extracted so a leading-edge event can run
			// it immediately without waiting out a full window.
			let lastFlushAt = Number.NEGATIVE_INFINITY;
			let lastConversationFlushAt = Number.NEGATIVE_INFINITY;
			const flushPendingConversations = () => {
				if (pendingConversationSessions.size === 0) return;
				notifyManager.batch(() => {
					for (const sessionId of pendingConversationSessions) {
						refreshLocalChat(sessionId);
					}
					pendingConversationSessions.clear();
				});
			};
			const scheduleConversationFlush = () => {
				if (conversationRefreshTimer !== undefined || pendingConversationSessions.size === 0) return;
				const sinceLastFlush = Date.now() - lastConversationFlushAt;
				if (sinceLastFlush >= INVALIDATE_WINDOW_MS) {
					lastConversationFlushAt = Date.now();
					flushPendingConversations();
					return;
				}
				conversationRefreshTimer = setTimeout(() => {
					conversationRefreshTimer = undefined;
					lastConversationFlushAt = Date.now();
					flushPendingConversations();
				}, INVALIDATE_WINDOW_MS - sinceLastFlush);
			};
			const flushPending = () => {
				notifyManager.batch(() => {
					if (allConversationsInvalidationPending) {
						invalidate(conversationQueryRoot);
						invalidate(reviewerConversationQueryRoot);
						allConversationsInvalidationPending = false;
						pendingConversationSessions.clear();
					}
					if (backgroundMembershipInvalidationPending) {
						invalidate(backgroundTasksQueryRoot);
						backgroundMembershipInvalidationPending = false;
					} else {
						for (const id of pendingTaskSessions) invalidate([...backgroundTasksQueryRoot, id]);
					}
					pendingTaskSessions.clear();
					if (shellTerminalsInvalidationPending) {
						invalidate(shellTerminalsQueryKey);
						shellTerminalsInvalidationPending = false;
					}
					if (sessionFoldersInvalidationPending) {
						invalidate(sessionFoldersQueryKey());
						sessionFoldersInvalidationPending = false;
					}
					if (workspaceInvalidationPending) {
						invalidate(workspaceQueryKey);
						invalidate(sessionUsageQueryRoot);
						workspaceInvalidationPending = false;
						lastWorkspaceRefreshAt = Date.now();
						idOnlyWorkspaceRefreshPending = false;
						if (allPRSummariesInvalidationPending) {
							invalidate(sessionScmSummaryQueryKey());
							invalidate(keptArtifactsQueryKey);
							allPRSummariesInvalidationPending = false;
						} else {
							for (const sessionId of pendingPRSummarySessions) {
								invalidate(sessionScmSummaryQueryKey(sessionId));
							}
						}
						pendingPRSummarySessions.clear();
					}
					if (allEventScopedCachesInvalidationPending) {
						invalidate(["session-reviews"]);
						invalidate(["session-interface-transition"]);
						invalidate(["agent-models"]);
						allEventScopedCachesInvalidationPending = false;
					}
					if (allEditorHandoffsInvalidationPending) {
						invalidate(editorHandoffQueryRoot);
						allEditorHandoffsInvalidationPending = false;
						pendingEditorHandoffSessions.clear();
					} else {
						for (const sessionId of pendingEditorHandoffSessions) {
							invalidate(editorHandoffQueryKey(sessionId));
						}
						pendingEditorHandoffSessions.clear();
					}
					for (const sessionId of pendingTurnSettingsSessions) {
						if (readConversationConfigOptionsNow(queryClient, sessionId)) invalidate(conversationConfigOptionsQueryKey(sessionId));
					}
					pendingTurnSettingsSessions.clear();
					for (const sessionId of pendingReviewSessions) {
						invalidate(sessionReviewsQueryKey(sessionId));
					}
					pendingReviewSessions.clear();
					for (const reviewId of pendingReviewerConversations) {
						invalidate(reviewerConversationQueryKey(reviewId));
					}
					pendingReviewerConversations.clear();
					for (const sessionId of pendingInterfaceTransitionSessions) {
						invalidate(["session-interface-transition", sessionId]);
					}
					pendingInterfaceTransitionSessions.clear();
					for (const scope of pendingModelCatalogScopes.values()) {
						// Catalogs are device-wide: pickers key them by agent, not by the
						// project the event names, so refresh every view of this agent
						// (pickers and Settings) together.
						invalidate(["agent-models", scope.agentId]);
					}
					pendingModelCatalogScopes.clear();
				});
			};
			// A busy stream must not postpone visible updates until traffic
			// stops, and the first event after a quiet period must not wait out
			// a full window either. Flush on the leading edge when the last
			// flush is at least one window old; otherwise coalesce this and
			// later events into a single trailing flush. invalidate() still
			// dedups the resulting refetches per key, so the leading edge
			// cannot start a refetch storm.
			const scheduleFlush = () => {
				if (refreshTimer !== undefined) return;
				const sinceLastFlush = Date.now() - lastFlushAt;
				if (sinceLastFlush >= INVALIDATE_WINDOW_MS) {
					lastFlushAt = Date.now();
					flushPending();
					return;
				}
				refreshTimer = setTimeout(() => {
					refreshTimer = undefined;
					lastFlushAt = Date.now();
					flushPending();
				}, INVALIDATE_WINDOW_MS - sinceLastFlush);
			};
			// Marks the workspace for the next flush once it is a full interval
			// old; until then a single timer waits for that moment.
			const queueIdOnlyWorkspaceRefresh = () => {
				idOnlyWorkspaceRefreshPending = true;
				const wait = lastWorkspaceRefreshAt + ID_ONLY_WORKSPACE_REFRESH_MS - Date.now();
				if (wait <= 0) {
					workspaceInvalidationPending = true;
					return;
				}
				if (idOnlyWorkspaceTimer !== undefined) return;
				idOnlyWorkspaceTimer = setTimeout(() => {
					idOnlyWorkspaceTimer = undefined;
					if (!idOnlyWorkspaceRefreshPending) return;
					queueIdOnlyWorkspaceRefresh();
					if (workspaceInvalidationPending) scheduleFlush();
				}, wait);
			};
			const refreshWorkspaces = (event?: Event) => {
				if (disposed) return;
				let conversationOnly = false;
				let modelCatalogOnly = false;
				let reviewSurfaceOnly = false;
				let idOnlySessionUpdate = false;
				// The sessions whose PR summaries this event can change; none means all.
				const prSummarySessions: string[] = [];
				if (event === undefined || event.type === "session_created" || event.type === "session_deleted") backgroundMembershipInvalidationPending = true;
				if (event === undefined) {
					sessionFoldersInvalidationPending = true;
					clearLiveChatDeltas(queryClient);
					allConversationsInvalidationPending = true;
					allEditorHandoffsInvalidationPending = true;
					allEventScopedCachesInvalidationPending = true;
				}
				if (event && "data" in event) {
					try {
						const decoded = JSON.parse(String((event as MessageEvent).data)) as {
							sessionId?: unknown;
							type?: unknown;
							payload?: unknown;
						};
						if (decoded.type === "session_created" || decoded.type === "session_deleted") backgroundMembershipInvalidationPending = true;
						if (decoded.type === "session_deleted" && typeof decoded.sessionId === "string" && decoded.sessionId) {
							clearLiveChatDeltas(queryClient, decoded.sessionId);
						}
						// The SSE endpoint sends the complete durable CDC event. Routing
						// fields such as sessionId live on that envelope, while trigger-built
						// details such as conversationId live inside its payload. Do not
						// mistake the payload for the entire event: doing so refreshes the
						// sidebar but leaves a Chat timeline frozen on its pre-turn snapshot.
						const payload =
							typeof decoded.payload === "object" && decoded.payload !== null
								? (decoded.payload as {
										conversationId?: unknown;
										reviewId?: unknown;
										reviewSurface?: unknown;
										reviewerConfigChanged?: unknown;
										interfaceTransitionId?: unknown;
										activity?: unknown;
										shellTerminalHandleId?: unknown;
										kind?: unknown;
										agentId?: unknown;
										fromSession?: unknown;
										toSession?: unknown;
										projectId?: unknown;
										sessionFolders?: unknown;
								  })
								: undefined;
						if (typeof decoded.sessionId === "string" && decoded.sessionId) prSummarySessions.push(decoded.sessionId);
						if (typeof decoded.sessionId === "string" && decoded.sessionId && payload && isChatNotice(decoded.type, payload)) botRows.notice(decoded.sessionId, undefined, payload);
						// Tasks of a chat with no readable provider are read again when its session changes.
						if (decoded.type === "session_updated" && payload?.reviewSurface !== true && typeof decoded.sessionId === "string" && decoded.sessionId
							&& queryClient.getQueryData<BackgroundTaskReading>([...backgroundTasksQueryRoot, decoded.sessionId])?.availability === "unavailable") {
							pendingTaskSessions.add(decoded.sessionId);
						}
						// A PR moved between sessions changes both of their summaries.
						for (const sessionId of [payload?.fromSession, payload?.toSession]) {
							if (typeof sessionId === "string" && sessionId) prSummarySessions.push(sessionId);
						}
						if (payload?.sessionFolders === true) {
							sessionFoldersInvalidationPending = true;
							conversationOnly = true;
						}
						// A shell's program title changed; only the shell list shows it.
						if (typeof payload?.shellTerminalHandleId === "string") {
							shellTerminalsInvalidationPending = true;
							conversationOnly = true;
						}
						// A review run can start or finish without this window asking for
						// it: an agent ran `ao review trigger`, auto-review fired, or a
						// reviewer submitted. Refresh that session's reviews so the
						// inspector shows it instead of a stale verdict.
						if (
							(decoded.type === "review_run_created" || decoded.type === "review_run_updated") &&
							typeof decoded.sessionId === "string" &&
							decoded.sessionId
						) {
							pendingReviewSessions.add(decoded.sessionId);
						}
						if (
							decoded.type === "session_updated" &&
							payload?.reviewSurface === true &&
							typeof decoded.sessionId === "string" &&
							decoded.sessionId
						) {
							pendingReviewSessions.add(decoded.sessionId);
							if (typeof payload.reviewId === "string" && payload.reviewId) {
								pendingReviewerConversations.add(payload.reviewId);
							}
							reviewSurfaceOnly = true;
						}
						if (
							decoded.type === "session_updated" &&
							payload?.reviewerConfigChanged === true &&
							typeof decoded.sessionId === "string" &&
							decoded.sessionId
						) {
							pendingReviewSessions.add(decoded.sessionId);
						}
						if (payload?.kind === "model_catalog" && typeof payload.agentId === "string" && typeof payload.projectId === "string") {
							pendingModelCatalogScopes.set(`${payload.agentId}\0${payload.projectId}`, {
								agentId: payload.agentId,
								projectId: payload.projectId,
							});
							modelCatalogOnly = true;
						}
						if (
							typeof payload?.reviewId === "string" &&
							payload.reviewId &&
							typeof payload.conversationId === "string" &&
							payload.conversationId
						) {
							pendingReviewerConversations.add(payload.reviewId);
							conversationOnly = true;
						} else if (
							typeof decoded.sessionId === "string" &&
							decoded.sessionId &&
							typeof payload?.interfaceTransitionId === "string" &&
							payload.interfaceTransitionId
						) {
							pendingInterfaceTransitionSessions.add(decoded.sessionId);
						}
						// A chat whose rows the stream pushes learns every change from its frames.
						const pushed = typeof decoded.sessionId === "string" && Boolean(localStream?.pushed?.has(decoded.sessionId));
						if (
							typeof decoded.sessionId === "string" &&
							decoded.sessionId &&
							typeof payload?.conversationId === "string" &&
							payload.conversationId
						) {
							// A chat whose rows the stream pushes learns every change from its frames.
							if (!pushed) pendingConversationSessions.add(decoded.sessionId);
							if ((payload as { turnSettings?: unknown }).turnSettings === true) pendingTurnSettingsSessions.add(decoded.sessionId);
							conversationOnly = true;
						}
						if (
							decoded.type === "session_updated" &&
							typeof decoded.sessionId === "string" &&
							decoded.sessionId &&
							payload?.reviewSurface !== true &&
							typeof payload?.conversationId !== "string" &&
							typeof payload?.interfaceTransitionId !== "string" &&
							typeof payload?.shellTerminalHandleId !== "string"
						) {
							idOnlySessionUpdate = isIdOnlySessionUpdate(payload);
							// What lets a starting chat leave "connecting" (sessionUpdateRefreshesChat); a pushed chat learns it from its frames.
							if (!pushed && sessionUpdateRefreshesChat(payload, conversationControllerState(queryClient, decoded.sessionId))) {
								pendingConversationSessions.add(decoded.sessionId);
							}
							// Native identity and provisioning changes carry the session-row
							// activity field. Recheck switch readiness even after its poll
							// budget expires, without reacting to id-only usage updates.
							if (typeof payload?.activity === "string") {
								pendingInterfaceTransitionSessions.add(decoded.sessionId);
							}
							pendingEditorHandoffSessions.add(decoded.sessionId);
						}
					} catch {
						// A malformed CDC payload still invalidates workspaces; it simply
						// cannot target a conversation cache precisely.
					}
				}
				if (!conversationOnly && !modelCatalogOnly && !reviewSurfaceOnly) {
					// Older daemons send only the session ID for both PR reports and usage updates.
					if (idOnlySessionUpdate) queueIdOnlyWorkspaceRefresh();
					else workspaceInvalidationPending = true;
					if (prSummarySessions.length === 0) allPRSummariesInvalidationPending = true;
					for (const sessionId of prSummarySessions) pendingPRSummarySessions.add(sessionId);
				}
				const hasGeneralPending =
					allConversationsInvalidationPending ||
					backgroundMembershipInvalidationPending ||
					pendingTaskSessions.size > 0 ||
					shellTerminalsInvalidationPending ||
					sessionFoldersInvalidationPending ||
					workspaceInvalidationPending ||
					allEventScopedCachesInvalidationPending ||
					allEditorHandoffsInvalidationPending ||
					pendingEditorHandoffSessions.size > 0 ||
					pendingTurnSettingsSessions.size > 0 ||
					pendingReviewSessions.size > 0 ||
					pendingReviewerConversations.size > 0 ||
					pendingInterfaceTransitionSessions.size > 0 ||
					pendingModelCatalogScopes.size > 0;
				if (hasGeneralPending) scheduleFlush();
				if (pendingConversationSessions.size > 0) scheduleConversationFlush();
			};

			// Kept artifacts change when a session or project leaves the list, or a
			// removed project is added back, and none of these has a CDC event of its
			// own, so watch the list itself, whatever refetched it. A project that
			// leaves takes its sessions' PR summaries too.
			let listed = listedWorkspaceIds(queryClient.getQueryData(workspaceQueryKey));
			const removeWorkspaceWatch = queryClient.getQueryCache().subscribe((cacheEvent: QueryCacheNotifyEvent) => {
				if (disposed) return;
				if (
					cacheEvent.type === "removed" &&
					cacheEvent.query.queryKey.length === 2 &&
					cacheEvent.query.queryKey[0] === conversationQueryRoot[0] &&
					typeof cacheEvent.query.queryKey[1] === "string"
				) {
					clearLiveChatDeltas(queryClient, cacheEvent.query.queryKey[1]);
					return;
				}
				if (cacheEvent.type !== "updated" || cacheEvent.action.type !== "success") return;
				if (cacheEvent.query.queryHash !== workspaceQueryHash) return;
				const previous = listed;
				listed = listedWorkspaceIds(cacheEvent.query.state.data);
				if (!previous || !listed) return;
				const next = listed;
				const projectLeft = [...previous.projects].some((id) => !next.projects.has(id));
				const projectArrived = [...next.projects].some((id) => !previous.projects.has(id));
				if (projectLeft) {
					invalidate(sessionScmSummaryQueryKey());
				} else if (Array.isArray(cacheEvent.query.state.data)) {
					for (const project of cacheEvent.query.state.data as WorkspaceSummary[]) {
						for (const session of project.sessions ?? []) {
							const prs = session.prs ?? [];
							if (prs.length === 0) continue;
							const key = sessionScmSummaryQueryKey(session.id);
							if (queryClient.getQueryState(key)?.fetchStatus === "fetching") continue;
							const cached = queryClient.getQueryData<{ prs?: SessionPRSummary[] }>(key);
							if (!cached) continue;
							const cachedPrs = cached.prs ?? [];
							const missing = prs.some((pr) => !cachedPrs.some((summary) => samePRUrl(summary.url, pr.url) || samePRUrl(summary.htmlUrl, pr.url)));
							if (missing) invalidate(key);
						}
					}
				}
				let sessionLeft = false;
				for (const id of previous.sessions) {
					if (!next.sessions.has(id)) {
						sessionLeft = true;
						clearLiveChatDeltas(queryClient, id);
					}
				}
				if (projectLeft || projectArrived || sessionLeft) invalidate(keptArtifactsQueryKey);
			});

			// Consecutive scheduled rebuilds since the stream last opened. Paces
			// the retry so a daemon that keeps refusing the stream is not
			// hammered on a flat cadence (#4323).
			let retries = 0;

			const scheduleRetry = () => {
				if (disposed || retryTimer) return;
				retries += 1;
				retryTimer = setTimeout(() => {
					retryTimer = undefined;
					connectSource();
				}, computeSseRetryDelayMs(retries));
			};

			// resumeAfter reopens a delivering stream to follow other local chats, after
			// the last event it delivered: it misses nothing, so it refreshes nothing.
			const connectSource = (resumeAfter?: string) => {
				// EventSource is unavailable in jsdom (tests) and some preview surfaces; guard it.
				if (disposed || typeof EventSource === "undefined") return;
				if (!hasTrustedApiBaseUrl()) {
					healthAttempt += 1;
					source?.close();
					source = undefined;
					sourceBaseUrl = undefined;
					setEventsConnectionState("disconnected");
					return;
				}
				const baseUrl = getApiBaseUrl();
				// Keep a still-usable source on the same base URL; replace one the
				// browser abandoned (CLOSED) or one bound to a stale port.
				if (source && sourceBaseUrl === baseUrl && source.readyState !== EVENTSOURCE_CLOSED) return;
				// A daemon that came back on a different port is a fresh target, not
				// a continuation of the dead one: do not make it serve the delay the
				// old port earned.
				if (sourceBaseUrl && sourceBaseUrl !== baseUrl) {
					retries = 0;
					localLastEventId = undefined;
				}
				if (heartbeatBaseUrl !== baseUrl) heartbeatBaseUrl = undefined;
				source?.close();
				source = undefined;
				sourceBaseUrl = baseUrl;
				if (getEventsConnectionState() === "connected") setEventsConnectionState("idle");
				lastFrameAt = performance.now();
				try {
					// Start at the newest event. Without a cursor the daemon replays the
					// whole change_log (up to 100k rows under retention) on every connect,
					// although onopen already refreshes everything below. The daemon then
					// sends a cursor id, so the browser's own reconnect replays only the gap.
					// A daemon from before the cursor existed answers 400; that base URL
					// falls back to the cursorless stream (see probeCursorSupport).
					const streamUrl = `${eventStreamBaseUrl(baseUrl)}/api/v1/events`;
					const useCursor = cursorUnsupportedBaseUrl !== baseUrl;
					const planned = useCursor && resumeAfter !== undefined;
					// A daemon that pushes chat rows answers first with a ready frame; any
					// other daemon ignores the extra parameters.
					const stream: LocalStream = { requested: useCursor ? followedLocalChats() : [], sawFirst: false };
					localStream = stream;
					keepConversationRowsSentFor(queryClient, "", stream.requested);
					source = new EventSource(useCursor ? localEventsUrl(streamUrl, planned ? resumeAfter : "latest", stream.requested) : `${streamUrl}?deltas=1`);
					const connectedSource = source;
					let opened = false;
					const sawFrame = (event?: Event) => {
						if (source !== connectedSource) return;
						lastFrameAt = performance.now();
						if (!event) return;
						stream.sawFirst = true;
						const lastEventId = (event as MessageEvent).lastEventId;
						if (lastEventId) localLastEventId = lastEventId;
					};
					source.onopen = () => {
						if (disposed || source !== connectedSource) return;
						sawFrame();
						const reopened = opened;
						opened = true;
						healthAttempt += 1;
						retries = 0;
						// Each connection says again whether it pushes rows.
						stream.sawFirst = false;
						stream.pushed = undefined;
						if (!(planned && !reopened) && (connectedOnce || getEventsConnectionState() === "disconnected")) {
							refreshAccounts();
							void queryClient.invalidateQueries({ queryKey: ["agent-readiness"], exact: true });
						}
						connectedOnce = true;
						setEventsConnectionState("connected");
						if (planned && !reopened) return;
						// Events emitted during the gap were lost; refetch once on (re)open.
						// A daemon restart may have settled rows a local chat holds unsettled.
						forgetRemoteConversationRereads(queryClient, "");
						botRows.readAgain();
						refreshWorkspaces();
					};
					source.onerror = () => {
						if (disposed || source !== connectedSource) return;
						// While readyState is CONNECTING the browser retries on its own;
						// either way the stream is not delivering, so surface it instead
						// of looping silently against a dead daemon.
						const dropped = getEventsConnectionState() !== "disconnected";
						setEventsConnectionState("disconnected");
						if (dropped) botRows.readAgain();
						// The browser would retry a planned reopen from its after, replaying
						// every event since; start again at the newest event instead.
						if (planned) connectedSource.close();
						if (source?.readyState === EVENTSOURCE_CLOSED) {
							// Closed before it ever opened: maybe this daemon rejects the cursor.
							if (!opened && useCursor) probeCursorSupport(baseUrl, `${streamUrl}?after=latest&deltas=1`);
							scheduleRetry();
						}
						const attempt = ++healthAttempt;
						void queryClient.refetchQueries(
							{ queryKey: workspaceQueryKey, type: "active" },
							{ throwOnError: true },
						).then(
							() => {
								if (attempt !== healthAttempt || source !== connectedSource) return;
							},
							() => {
								if (attempt !== healthAttempt || source !== connectedSource) return;
							},
						);
					};
					const delivered = (event: Event) => {
						sawFrame(event);
						refreshWorkspaces(event);
					};
					source.onmessage = delivered; // unnamed events, if any
					for (const type of CDC_EVENT_TYPES) {
						source.addEventListener(type, delivered);
					}
					source.addEventListener("background_tasks_changed", (event) => {
						if (disposed || source !== connectedSource) return;
						sawFrame();
						let id: unknown;
						try { id = JSON.parse((event as MessageEvent).data); } catch { return; }
						if (typeof id !== "string" || !id) return;
						pendingTaskSessions.add(id);
						scheduleFlush();
					});
					source.addEventListener("chat_delta", (event) => {
						if (disposed || source !== connectedSource) return;
						sawFrame();
						let parsed: unknown;
						try { parsed = JSON.parse((event as MessageEvent).data); } catch { return; }
						if (!isLiveChatDelta(parsed)) return;
						botRows.notice(parsed.sessionId, undefined, { chatDelta: true });
						if (applyLiveChatDelta(queryClient, parsed)) {
							refreshLocalChat(parsed.sessionId);
						}
					});
					source.addEventListener("cursor", sawFrame);
					source.addEventListener("heartbeat", (event) => {
						if (source !== connectedSource) return;
						sawFrame(event);
						heartbeatBaseUrl = baseUrl;
					});
					source.addEventListener("chat_rows_ready", (event) => {
						if (disposed || source !== connectedSource) return;
						const first = !stream.sawFirst;
						sawFrame(event);
						// Only a first frame says the daemon pushes rows; the chats it lists are the ones it accepted.
						if (!first) return;
						stream.pushed = readyChatSessions(event);
						planLocalFollow();
					});
					source.addEventListener("chat_rows", (event) => {
						if (disposed || source !== connectedSource) return;
						sawFrame(event);
						const frame = parseChatRowsFrame(event);
						if (!frame || !stream.pushed?.has(frame.sessionId)) return;
						// A chat the daemon stopped following goes back to notices on this stream.
						if (frame.mode === "error") stream.pushed.delete(frame.sessionId);
						applyConversationRows(queryClient, undefined, frame, () => refreshLocalChat(frame.sessionId));
						// A first read still in flight may predate this frame, which only a loaded chat keeps.
						if (queryClient.getQueryData(conversationQueryKey(frame.sessionId)) === undefined) refreshLocalChat(frame.sessionId);
					});
					// EventSource auto-reconnects and resumes via Last-Event-ID while
					// CONNECTING; scheduleRetry only covers the terminal CLOSED state.
				} catch {
					// No source means no error event and nothing for the stall check or a
					// status echo to reopen, so retry here or the stream never comes back.
					source = undefined;
					setEventsConnectionState("disconnected");
					scheduleRetry();
				}
			};

			// Reopens the local stream when the local chats it should follow changed, once
			// the open chats settle. Only a delivering stream that pushes rows is worth
			// reopening; until its ready frame, notices keep every chat current.
			function planLocalFollow() {
				if (localPlanTimer !== undefined) return;
				localPlanTimer = setTimeout(() => {
					localPlanTimer = undefined;
					const stream = localStream;
					if (disposed || retryTimer || !stream?.pushed || !source || source.readyState === EVENTSOURCE_CLOSED) return;
					const wanted = followedLocalChats();
					if (wanted.length === stream.requested.length && wanted.every((sessionId) => stream.requested.includes(sessionId))) return;
					source.close();
					source = undefined;
					connectSource(localLastEventId);
				}, REMOTE_FOLLOW_DEBOUNCE_MS);
			}

			// Main re-pushes the same status on every getStatus poll (~10s) when it is
			// attached to a daemon it did not spawn. Only a real change (state, port or
			// pid) can mean missed events; refreshing on each echo refetched every open
			// conversation and the workspace list every 10 seconds.
			let lastDaemonStatusKey: string | undefined;
			const removeDaemonListener = aoBridge.daemon.onStatus((status) => {
				const key = `${status?.state}:${status?.port ?? ""}:${status?.pid ?? ""}`;
				const changed = key !== lastDaemonStatusKey;
				lastDaemonStatusKey = key;
				// An echo also reopens a stream the browser closed without an error, which
				// scheduled no retry (one that did keeps its backoff). Without this, that
				// stream stayed closed until the daemon's status changed.
				if (changed || (source?.readyState === EVENTSOURCE_CLOSED && !retryTimer)) connectSource();
				if (changed) refreshWorkspaces();
			});
			// A stream to a daemon that sends heartbeats and has gone quiet is rebuilt.
			// Its onopen refreshes every open chat, so a stalled turn catches up at once.
			// A pending retry already owns the next attempt, and keeps its backoff.
			const stallWatch = setInterval(() => {
				for (const [hostId, { stream }] of remoteSources) {
					if (stream && performance.now() - stream.lastFrameAt >= REMOTE_STREAM_QUIET_MS) setRemoteEventsConnected(hostId, false);
				}
				if (disposed || retryTimer || !source || heartbeatBaseUrl !== sourceBaseUrl) return;
				if (performance.now() - lastFrameAt < EVENT_STREAM_STALL_MS) return;
				source.close();
				setEventsConnectionState("disconnected");
				connectSource();
			}, EVENT_STREAM_STALL_CHECK_MS);
			// Rebind when the daemon comes back on a different port, independent of
			// status-event ordering.
			const removeBaseUrlListener = subscribeApiBaseUrl(() => connectSource());
			connectSource();
			const removeConnectedHostsListener = subscribeConnectedHosts(syncRemoteSources);
			syncRemoteSources();

			return () => {
				healthAttempt += 1;
				disposed = true;
				if (refreshTimer !== undefined) clearTimeout(refreshTimer);
				if (conversationRefreshTimer !== undefined) clearTimeout(conversationRefreshTimer);
				if (idOnlyWorkspaceTimer !== undefined) clearTimeout(idOnlyWorkspaceTimer);
				pendingConversationSessions.clear();
				pendingTurnSettingsSessions.clear();
				pendingReviewSessions.clear();
				pendingInterfaceTransitionSessions.clear();
				pendingModelCatalogScopes.clear();
				refreshes.clear();
				if (retryTimer) clearTimeout(retryTimer);
				clearInterval(stallWatch);
				removeDaemonListener();
				removeBaseUrlListener();
				removeConnectedHostsListener();
				removeWorkspaceWatch();
				pendingPRSummarySessions.clear();
				source?.close();
				for (const [hostId, connection] of remoteSources) {
					setRemoteEventsConnected(hostId, false);
					connection.close?.();
					if (connection.pollTimer !== undefined) clearInterval(connection.pollTimer);
					if (connection.idOnlyTimer !== undefined) clearTimeout(connection.idOnlyTimer);
					if (connection.flushTimer !== undefined) clearTimeout(connection.flushTimer);
					stopRemoteTimers(connection);
				}
				remoteSources.clear();
				stopWatchingRemoteChats();
				stopProvidingKeptCurrent();
				stopWatchingLocalChats();
				if (localPlanTimer !== undefined) clearTimeout(localPlanTimer);
				for (const timer of localGraceTimers) clearTimeout(timer);
				localGraceTimers.clear();
				botRows.stop();
				stopPersistingRemoteCache();
				stopPersistingLocalChats();
				clearLiveChatDeltas(queryClient);
				setEventsConnectionState("idle");
			};
		},
	};
}
