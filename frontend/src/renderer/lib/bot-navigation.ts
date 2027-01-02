import type { QueryClient } from "@tanstack/react-query";
import { createContext } from "react";
import { conversationQueryKey, conversationQueryOptions } from "../hooks/useConversation";
import { SESSION_HOLD_LIMIT_MS } from "../hooks/useHeldSession";
import { readsChatHistory, readsSessionChatHistory } from "../hooks/useSwitchHistoryRead";
import type { WorkspaceSession } from "../types/workspace";
import { loadSessionView } from "./session-view-chunk";

/**
 * On an orchestrator's page: opens one of its sessions' chats as a tab in the page's right sidebar.
 * Answers false for a session that has to open on its own page (a terminal session, or not one of its own).
 */
export const OpenSessionInPanel = createContext<((sessionId: string) => boolean) | undefined>(undefined);

/**
 * Moving between an orchestrator and the sessions it started keeps the page
 * being left on screen while the next one's data loads, so nothing draws empty
 * in between. The wait is capped like a session switch's hold: past it the page
 * opens and loads as it always did. Errors are left to the page, which shows
 * them itself.
 */
export function withinSwitchLimit(work: Promise<unknown>, limitMs = SESSION_HOLD_LIMIT_MS): Promise<void> {
	return new Promise((resolve) => {
		const timer = window.setTimeout(resolve, limitMs);
		const done = () => {
			window.clearTimeout(timer);
			resolve();
		};
		work.then(done, done);
	});
}

/**
 * Reads a local chat's history once, unless it is already read; an opened chat then draws its messages at once.
 * A session already in hand (one just read by its id) decides that itself, since the workspace list may not hold it.
 */
export function readChatAhead(queryClient: QueryClient, sessionId: string, session?: WorkspaceSession): Promise<unknown> {
	if (!(session ? readsSessionChatHistory(session) : readsChatHistory(queryClient, sessionId))) return Promise.resolve();
	if (queryClient.getQueryData(conversationQueryKey(sessionId)) !== undefined) return Promise.resolve();
	return queryClient.prefetchInfiniteQuery(conversationQueryOptions(sessionId));
}

/**
 * What a session an orchestrator started needs before it opens from the session list: the session view and its chat.
 * The list's own row decides the chat read, since a new worker reaches that list before the workspace list.
 */
export function readBotSessionAhead(queryClient: QueryClient, sessionId: string, session?: WorkspaceSession): Promise<void> {
	return withinSwitchLimit(Promise.all([loadSessionView(), readChatAhead(queryClient, sessionId, session)]));
}
