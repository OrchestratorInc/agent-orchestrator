import { hashKey, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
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
export function useSwitchHistoryRead(sessionId: string | undefined): boolean {
	const queryClient = useQueryClient();
	useLayoutEffect(() => {
		if (!sessionId || !readsChatHistory(queryClient, sessionId)) return;
		const state = queryClient.getQueryState(conversationQueryKey(sessionId));
		if (state?.data === undefined) {
			void queryClient.prefetchInfiniteQuery(conversationQueryOptions(sessionId));
		} else if (state.isInvalidated) {
			refreshLocalConversationOnce(queryClient, sessionId);
		}
	}, [queryClient, sessionId]);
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
