import { hashKey, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { hasTrustedApiBaseUrl } from "../lib/api-client";
import { savedConversationQueryKey } from "../lib/local-chat-cache";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import {
	conversationQueryKey,
	conversationQueryOptions,
	isLocalConversationRefreshing,
	refreshLocalConversationOnce,
	subscribeLocalConversationRefresh,
} from "./useConversation";
import { workspaceQueryKey } from "./useWorkspaceQuery";

/** A local chat whose history can be read before its view renders (the sidebar's hover prefetch, on a switch). */
export function readsChatHistory(queryClient: QueryClient, sessionId: string): boolean {
	const session = queryClient
		.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)
		?.flatMap((workspace) => workspace.sessions)
		.find((candidate) => candidate.id === sessionId);
	return readsSessionChatHistory(session);
}

/** The same check for a session already in hand, such as one just read by its id. */
export function readsSessionChatHistory(session: WorkspaceSession | undefined): boolean {
	if (!hasTrustedApiBaseUrl()) return false;
	// An imported chat has no conversation to read until it resumes on open.
	return session?.mode === "chat" && !session.cloud && !session.needsResume;
}

/**
 * Starts reading a local chat's history (or catching up a cached chat that
 * changed while closed) as a switch to it begins, alongside the destination's
 * render rather than after it.
 *
 * Returns whether that chat's first read or reopen catch-up is still in flight,
 * whoever started it: the switch holds the session on screen until it lands
 * (useHeldSession).
 */
export function useSwitchHistoryRead(sessionId: string | undefined, readable?: boolean): boolean {
	const queryClient = useQueryClient();
	useLayoutEffect(() => {
		if (!sessionId || !(readable ?? readsChatHistory(queryClient, sessionId))) return;
		const state = queryClient.getQueryState(conversationQueryKey(sessionId));
		if (state?.data === undefined) {
			void queryClient.prefetchInfiniteQuery(conversationQueryOptions(sessionId));
		} else if (state.isInvalidated) {
			refreshLocalConversationOnce(queryClient, sessionId);
		}
	}, [queryClient, readable, sessionId]);
	const hash = useMemo(() => (sessionId ? hashKey(conversationQueryKey(sessionId)) : undefined), [sessionId]);
	const savedHash = useMemo(() => (sessionId ? hashKey(savedConversationQueryKey(sessionId)) : undefined), [sessionId]);
	const subscribe = useCallback((onChange: () => void) => {
		const stopCache = queryClient.getQueryCache().subscribe(onChange);
		const stopRefresh = subscribeLocalConversationRefresh(queryClient, onChange);
		return () => {
			stopCache();
			stopRefresh();
		};
	}, [queryClient]);
	// A boolean, so the chat's streamed updates (cache events too) re-render nothing.
	const readInFlight = useCallback(() => {
		if (!sessionId || !hash || !savedHash) return false;
		if (isLocalConversationRefreshing(queryClient, sessionId)) return true;
		const cache = queryClient.getQueryCache();
		const state = cache.get(hash)?.state;
		return state !== undefined && state.data === undefined && state.fetchStatus === "fetching" && cache.get(savedHash)?.state.data === undefined;
	}, [hash, queryClient, savedHash, sessionId]);
	return useSyncExternalStore(subscribe, readInFlight, readInFlight);
}

/** What a page that opens a chat itself shows while that chat's history is read. */
export type HistoryReadHold = "none" | "blank" | "loading";

/**
 * For a page that mounts a chat itself rather than through the session switch
 * (a bot's page): reads the chat's history (or catches up a cached copy that
 * changed while closed) before the chat mounts, so it opens on its final
 * transcript instead of a stale copy that then fills in under the reader.
 *
 * Says what to draw in the chat's place meanwhile: nothing at first, as a
 * session switch keeps the last frame, then the page's loading state once
 * `limitMs` passes. Only the opening read holds: once the chat has shown for a
 * session, later reads never take it off screen.
 */
export function useHistoryReadHold(sessionId: string | undefined, limitMs: number): HistoryReadHold {
	const queryClient = useQueryClient();
	const inFlight = useSwitchHistoryRead(sessionId, Boolean(sessionId));
	// The read starts in useSwitchHistoryRead's layout effect, after this render.
	// Setting this from a layout effect re-renders before paint, with the read's
	// state known, so the chat never paints the copy it is about to replace.
	const [started, setStarted] = useState<string>();
	useLayoutEffect(() => setStarted(sessionId), [sessionId]);
	const [released, setReleased] = useState<string>();
	// The session whose opening read was followed by one more catch-up.
	const caughtUpAgain = useRef<string | undefined>(undefined);
	const holding = Boolean(sessionId) && released !== sessionId && (started !== sessionId || inFlight);
	useLayoutEffect(() => {
		if (!sessionId || started !== sessionId || inFlight || released === sessionId) return;
		// An event that landed during the read (a reply still streaming) leaves the
		// closed chat stale, and the read skips it while nothing shows the chat. Catch
		// up once more so the chat opens on it; only once, so a read that keeps failing
		// or a reply that keeps streaming cannot hold the chat back.
		const state = queryClient.getQueryState(conversationQueryKey(sessionId));
		if (state?.data !== undefined && state.isInvalidated && caughtUpAgain.current !== sessionId) {
			caughtUpAgain.current = sessionId;
			refreshLocalConversationOnce(queryClient, sessionId);
			if (isLocalConversationRefreshing(queryClient, sessionId)) return;
		}
		setReleased(sessionId);
	}, [inFlight, queryClient, released, sessionId, started]);
	const [waitedOut, setWaitedOut] = useState<string>();
	useEffect(() => {
		if (!holding || !sessionId) return;
		const timer = window.setTimeout(() => setWaitedOut(sessionId), limitMs);
		return () => window.clearTimeout(timer);
	}, [holding, limitMs, sessionId]);
	if (!holding) return "none";
	return waitedOut === sessionId ? "loading" : "blank";
}
