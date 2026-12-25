import { hashKey, notifyManager, type QueryCacheNotifyEvent, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { aoBridge } from "./bridge";
import { eventStreamBaseUrl, getApiBaseUrl, hasTrustedApiBaseUrl, subscribeApiBaseUrl } from "./api-client";
import { getEventsConnectionState, setEventsConnectionState } from "./events-connection";
import { computeSseRetryDelayMs, REMOTE_POLL_MAX_MS, REMOTE_POLL_MS } from "./sse-backoff";
import { workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { keptArtifactsQueryKey } from "../hooks/useKeptArtifacts";
import { sessionScmSummaryQueryKey, type SessionPRSummary } from "../hooks/useSessionScmSummary";
import { BOT_LAST_MESSAGE_REFETCH_MS, botLastMessageQueryKey } from "../hooks/useBotLastMessage";
import { samePRUrl } from "./pr-display";
import type { WorkspaceSummary } from "../types/workspace";
import { applyLiveChatDelta, clearLiveChatDeltas, conversationConfigOptionsQueryKey, conversationControllerState, conversationQueryKey, conversationQueryRoot, forgetRemoteConversationRereads, isLocalConversationRefreshing, keepsConversationCached, type LiveChatDelta, readConversationConfigOptionsNow, refreshLocalConversationOnce, refreshLocalConversationTail, refreshRemoteConversationOnce } from "../hooks/useConversation";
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
			type RemoteConnection = {
				base: string;
				close?: () => void;
				pollTimer?: ReturnType<typeof setTimeout>;
				pollDelay?: number;
				lastRefreshAt: number;
				lastEventFlushAt: number;
				idOnlyTimer?: ReturnType<typeof setTimeout>;
				flushTimer?: ReturnType<typeof setTimeout>;
				// Stream failures since it last delivered a frame, and the pending reopen.
				failures: number;
				reopenTimer?: ReturnType<typeof setTimeout>;
			};
			const remoteSources = new Map<string, RemoteConnection>();
			// Only a chat someone is looking at is read over the tunnel. A closed one
			// reads what changed when it opens again.
			const refreshOpenRemoteChat = (hostId: string, sessionId: string) => {
				if (disposed || !baseUrlForHost(hostId)) return;
				if (!queryClient.getQueryCache().find({ queryKey: conversationQueryKey(sessionId, hostId), type: "active" })) return;
				refreshRemoteConversationOnce(queryClient, sessionId, hostId);
			};
			const refreshOpenRemoteChats = (hostId: string) => {
				for (const query of queryClient.getQueryCache().findAll({ queryKey: ["remote-conversation", hostId], type: "active" })) {
					const sessionId = query.queryKey[2];
					if (typeof sessionId === "string") refreshRemoteConversationOnce(queryClient, sessionId, hostId);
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
			// A bot's sidebar preview rereads its chat's tail when that chat changes,
			// at most once per BOT_LAST_MESSAGE_REFETCH_MS, instead of on a timer.
			const botPreviewRefreshes = new Map<string, { at: number; timer?: ReturnType<typeof setTimeout> }>();
			const refreshBotPreview = (sessionId: string) => {
				if (queryClient.getQueryCache().findAll({ queryKey: botLastMessageQueryKey(sessionId) }).length === 0) return;
				let entry = botPreviewRefreshes.get(sessionId);
				if (!entry) {
					entry = { at: Number.NEGATIVE_INFINITY };
					botPreviewRefreshes.set(sessionId, entry);
				}
				if (entry.timer !== undefined) return;
				const current = entry;
				const run = () => {
					current.timer = undefined;
					current.at = Date.now();
					invalidate(botLastMessageQueryKey(sessionId));
				};
				const wait = current.at + BOT_LAST_MESSAGE_REFETCH_MS - Date.now();
				if (wait <= 0) run();
				else current.timer = setTimeout(run, wait);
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
			const refreshRemote = (hostId: string, reconnect = false) => {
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
					invalidate(["project", hostId]);
					invalidate(["project-config", hostId]);
					// A reconnect may follow a host restart, which settles stranded rows.
					if (reconnect) forgetRemoteConversationRereads(queryClient, hostId);
					if (reconnect) invalidate(["remote-conversation", hostId]);
					if (reconnect) invalidate(["reviewer-conversation", hostId]);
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
			const remoteReadsFailing = (hostId: string) => {
				const queries = queryClient.getQueryCache().findAll({ queryKey: ["remote-workspaces", hostId], type: "active" });
				return queries.length > 0 && queries.every((query) => query.state.errorUpdatedAt > query.state.dataUpdatedAt);
			};
			// A host whose reads fail is polled less often, up to REMOTE_POLL_MAX_MS.
			const scheduleRemotePoll = (hostId: string, connection: RemoteConnection, delay = REMOTE_POLL_MS) => {
				connection.pollDelay = delay;
				connection.pollTimer = setTimeout(() => {
					if (disposed || remoteSources.get(hostId) !== connection) return;
					pollRemote(hostId);
					scheduleRemotePoll(hostId, connection, remoteReadsFailing(hostId) ? Math.min(delay * 2, REMOTE_POLL_MAX_MS) : REMOTE_POLL_MS);
				}, delay);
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
				const connection: RemoteConnection = { base, lastRefreshAt: Number.NEGATIVE_INFINITY, lastEventFlushAt: Number.NEGATIVE_INFINITY, failures: 0 };
				remoteSources.set(hostId, connection);
				refreshRemote(hostId, true);
				scheduleRemotePoll(hostId, connection);
				const openStream = () => { connection.close = probeRemoteSse(
					`${base.replace(/\/+$/, "")}/api/v1/events?after=latest`,
					CDC_EVENT_TYPES,
					(event) => {
						if (disposed || remoteSources.get(hostId) !== connection) return;
						// The same routing as the local stream: a conversation event refreshes
						// only that chat, and an id-only session update is rate limited.
						let conversationOnly = false;
						let idOnlySessionUpdate = false;
						if ("data" in event) {
							try {
								const decoded = JSON.parse(String((event as MessageEvent).data)) as {
									type?: unknown;
									sessionId?: unknown;
									payload?: { conversationId?: unknown; reviewId?: unknown; reviewSurface?: unknown; interfaceTransitionId?: unknown; shellTerminalHandleId?: unknown; turnSettings?: unknown };
								};
								const payload = typeof decoded.payload === "object" && decoded.payload !== null ? decoded.payload : undefined;
								const sessionId = typeof decoded.sessionId === "string" && decoded.sessionId ? decoded.sessionId : undefined;
								if (payload?.reviewSurface === true && sessionId) {
									invalidate(sessionReviewsQueryKey(sessionId, hostId));
									if (typeof payload.reviewId === "string" && payload.reviewId) {
										invalidate(["reviewer-conversation", hostId, payload.reviewId]);
									}
									conversationOnly = true;
								} else if (typeof payload?.reviewId === "string") {
									invalidate(["reviewer-conversation", hostId, payload.reviewId]);
									conversationOnly = typeof payload.conversationId === "string";
								} else if (sessionId && typeof payload?.conversationId === "string") {
									refreshOpenRemoteChat(hostId, sessionId);
									if (payload.turnSettings === true && readConversationConfigOptionsNow(queryClient, sessionId, hostId)) invalidate(conversationConfigOptionsQueryKey(sessionId, hostId));
									conversationOnly = true;
								} else if (typeof payload?.shellTerminalHandleId === "string") {
									invalidate(shellTerminalsQueryKeyForHost(hostId));
									conversationOnly = true;
								} else if (decoded.type === "session_updated" && sessionId && typeof payload?.interfaceTransitionId !== "string") {
									idOnlySessionUpdate = isIdOnlySessionUpdate(payload);
									// A chat that is starting or waking leaves "connecting" on a
									// session update (sessionUpdateRefreshesChat).
									if (sessionUpdateRefreshesChat(payload, conversationControllerState(queryClient, sessionId, hostId))) refreshOpenRemoteChat(hostId, sessionId);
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
						if (remoteSources.get(hostId) !== connection) return;
						connection.failures = 0;
						if (connection.pollTimer !== undefined) clearTimeout(connection.pollTimer);
						connection.pollTimer = undefined;
						refreshRemote(hostId, true);
						// Only a live-page read clears a failed read's alert, and an idle chat
						// has no event to prompt one.
						refreshOpenRemoteChats(hostId);
					},
					() => {
						if (remoteSources.get(hostId) !== connection) return;
						if (connection.pollTimer === undefined) scheduleRemotePoll(hostId, connection);
						refreshRemote(hostId);
						// A host that stays connected never rebuilds its stream, so without a
						// reopen one dropped link would leave it on the 2 s poll for good.
						connection.failures += 1;
						connection.reopenTimer ??= setTimeout(() => {
							connection.reopenTimer = undefined;
							if (!disposed && remoteSources.get(hostId) === connection) openStream();
						}, computeSseRetryDelayMs(connection.failures));
					},
				); };
				openStream();
			};
			const syncRemoteSources = () => {
				const active = new Set(connectedHosts());
				for (const [hostId, connection] of remoteSources) {
					if (active.has(hostId) && connection.base === baseUrlForHost(hostId)) continue;
					connection.close?.();
					if (connection.pollTimer !== undefined) clearTimeout(connection.pollTimer);
					if (connection.idOnlyTimer !== undefined) clearTimeout(connection.idOnlyTimer);
					if (connection.flushTimer !== undefined) clearTimeout(connection.flushTimer);
					if (connection.reopenTimer !== undefined) clearTimeout(connection.reopenTimer);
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
						refreshBotPreview(sessionId);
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
				let checkResult = false;
				// The sessions whose PR summaries this event can change; none means all.
				const prSummarySessions: string[] = [];
				if (event === undefined || event.type === "session_created" || event.type === "session_deleted") backgroundMembershipInvalidationPending = true;
				if (event === undefined) {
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
						// Check results come in bursts of dozens per push.
						checkResult = decoded.type === "pr_check_recorded";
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
								  })
								: undefined;
						if (typeof decoded.sessionId === "string" && decoded.sessionId) prSummarySessions.push(decoded.sessionId);
						// Tasks of a chat with no readable provider are read again when its session changes.
						if (decoded.type === "session_updated" && payload?.reviewSurface !== true && typeof decoded.sessionId === "string" && decoded.sessionId
							&& queryClient.getQueryData<BackgroundTaskReading>([...backgroundTasksQueryRoot, decoded.sessionId])?.availability === "unavailable") {
							pendingTaskSessions.add(decoded.sessionId);
						}
						// A PR moved between sessions changes both of their summaries.
						for (const sessionId of [payload?.fromSession, payload?.toSession]) {
							if (typeof sessionId === "string" && sessionId) prSummarySessions.push(sessionId);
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
						if (
							typeof decoded.sessionId === "string" &&
							decoded.sessionId &&
							typeof payload?.conversationId === "string" &&
							payload.conversationId
						) {
							pendingConversationSessions.add(decoded.sessionId);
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
							// What lets a starting chat leave "connecting" (sessionUpdateRefreshesChat).
							if (sessionUpdateRefreshesChat(payload, conversationControllerState(queryClient, decoded.sessionId))) {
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
					if (idOnlySessionUpdate || checkResult) queueIdOnlyWorkspaceRefresh();
					else workspaceInvalidationPending = true;
					if (prSummarySessions.length === 0) allPRSummariesInvalidationPending = true;
					else if (checkResult) for (const sessionId of prSummarySessions) invalidate(sessionScmSummaryQueryKey(sessionId));
					else for (const sessionId of prSummarySessions) pendingPRSummarySessions.add(sessionId);
				}
				const hasGeneralPending =
					allConversationsInvalidationPending ||
					backgroundMembershipInvalidationPending ||
					pendingTaskSessions.size > 0 ||
					shellTerminalsInvalidationPending ||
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
				const [root, hostId] = cacheEvent.query.queryKey;
				if (root === "remote-workspaces" && typeof hostId === "string") {
					// A host that answers again goes back to the short poll at once.
					const connection = remoteSources.get(hostId);
					if (connection?.pollTimer !== undefined && (connection.pollDelay ?? REMOTE_POLL_MS) > REMOTE_POLL_MS) {
						clearTimeout(connection.pollTimer);
						scheduleRemotePoll(hostId, connection);
					}
					return;
				}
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

			const connectSource = () => {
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
				if (sourceBaseUrl && sourceBaseUrl !== baseUrl) retries = 0;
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
					const connectedUrl = useCursor ? `${streamUrl}?after=latest&deltas=1` : `${streamUrl}?deltas=1`;
					source = new EventSource(connectedUrl);
					const connectedSource = source;
					let opened = false;
					const sawFrame = () => {
						if (source === connectedSource) lastFrameAt = performance.now();
					};
					source.onopen = () => {
						if (disposed || source !== connectedSource) return;
						sawFrame();
						opened = true;
						healthAttempt += 1;
						retries = 0;
						setEventsConnectionState("connected");
						// Events emitted during the gap were lost; refetch once on (re)open.
						refreshWorkspaces();
						if (queryClient.getQueryCache().findAll({ queryKey: ["bots", "last-message", "local"] }).length > 0) invalidate(["bots", "last-message", "local"]);
					};
					source.onerror = () => {
						if (disposed || source !== connectedSource) return;
						// While readyState is CONNECTING the browser retries on its own;
						// either way the stream is not delivering, so surface it instead
						// of looping silently against a dead daemon.
						setEventsConnectionState("disconnected");
						if (source?.readyState === EVENTSOURCE_CLOSED) {
							// Closed before it ever opened: maybe this daemon rejects the cursor.
							if (!opened && useCursor) probeCursorSupport(baseUrl, connectedUrl);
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
						sawFrame();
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
						refreshBotPreview(parsed.sessionId);
						if (applyLiveChatDelta(queryClient, parsed)) {
							refreshLocalChat(parsed.sessionId);
						}
					});
					source.addEventListener("cursor", sawFrame);
					source.addEventListener("heartbeat", () => {
						if (source !== connectedSource) return;
						sawFrame();
						heartbeatBaseUrl = baseUrl;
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
				if (disposed || retryTimer || !source || heartbeatBaseUrl !== sourceBaseUrl) return;
				if (performance.now() - lastFrameAt < EVENT_STREAM_STALL_MS) return;
				source.close();
				setEventsConnectionState("disconnected");
				connectSource();
			}, EVENT_STREAM_STALL_CHECK_MS);
			// Rebind when the daemon comes back on a different port, independent of
			// status-event ordering.
			const removeBaseUrlListener = subscribeApiBaseUrl(connectSource);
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
				for (const entry of botPreviewRefreshes.values()) if (entry.timer !== undefined) clearTimeout(entry.timer);
				botPreviewRefreshes.clear();
				if (retryTimer) clearTimeout(retryTimer);
				clearInterval(stallWatch);
				removeDaemonListener();
				removeBaseUrlListener();
				removeConnectedHostsListener();
				removeWorkspaceWatch();
				pendingPRSummarySessions.clear();
				source?.close();
				for (const connection of remoteSources.values()) {
					connection.close?.();
					if (connection.pollTimer !== undefined) clearTimeout(connection.pollTimer);
					if (connection.idOnlyTimer !== undefined) clearTimeout(connection.idOnlyTimer);
					if (connection.flushTimer !== undefined) clearTimeout(connection.flushTimer);
					if (connection.reopenTimer !== undefined) clearTimeout(connection.reopenTimer);
				}
				remoteSources.clear();
				stopPersistingRemoteCache();
				stopPersistingLocalChats();
				clearLiveChatDeltas(queryClient);
				setEventsConnectionState("idle");
			};
		},
	};
}
