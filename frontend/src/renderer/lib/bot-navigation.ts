import type { QueryClient } from "@tanstack/react-query";
import { type Bot, botLastMessageQueryKey, botLastMessageQueryOptions, botQueryOptions, botsQueryKey } from "../hooks/useBots";
import { conversationQueryKey, conversationQueryOptions } from "../hooks/useConversation";
import { SESSION_HOLD_LIMIT_MS } from "../hooks/useHeldSession";
import { readsChatHistory } from "../hooks/useSwitchHistoryRead";
import { directSessionQueryOptions, workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import type { WorkspaceSummary } from "../types/workspace";
import { loadSessionView } from "./session-view-chunk";

/**
 * Moving between a bot and the sessions it started keeps the page being left on
 * screen while the next one's data loads, so nothing draws empty in between. The
 * wait is capped like a session switch's hold: past it the page opens and loads
 * as it always did. Errors are left to the page, which shows them itself.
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

/** Reads a local chat's history once, unless it is already read; an opened chat then draws its messages at once. */
function readChatAhead(queryClient: QueryClient, sessionId: string): Promise<unknown> {
	if (!readsChatHistory(queryClient, sessionId)) return Promise.resolve();
	if (queryClient.getQueryData(conversationQueryKey(sessionId)) !== undefined) return Promise.resolve();
	return queryClient.prefetchInfiniteQuery(conversationQueryOptions(sessionId));
}

/** Reads a session by its id once, when neither the workspace list nor an earlier read holds it. */
function readSessionAhead(queryClient: QueryClient, sessionId: string): Promise<unknown> {
	const listed = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)?.some((workspace) => workspace.sessions.some((session) => session.id === sessionId));
	const options = directSessionQueryOptions(queryClient, sessionId);
	if (listed || queryClient.getQueryData(options.queryKey) !== undefined) return Promise.resolve();
	return queryClient.prefetchQuery(options);
}

/** What a session a bot started needs before it opens from the bot's list: the session view and its chat. */
export function readBotSessionAhead(queryClient: QueryClient, sessionId: string): Promise<void> {
	return withinSwitchLimit(Promise.all([loadSessionView(), readChatAhead(queryClient, sessionId)]));
}

/**
 * What the bot page needs to draw its chat at once: the bot, its home session,
 * its last message (which says whether setup is open) and its home chat. Anything already read
 * is used as it is, so coming back to a bot waits for nothing.
 */
export function readBotPageAhead(queryClient: QueryClient, botId: string): Promise<void> {
	const read = async () => {
		const bot = queryClient.getQueryData<Bot>(botQueryOptions(botId).queryKey)
			?? queryClient.getQueryData<Bot[]>(botsQueryKey)?.find((item) => item.id === botId)
			?? (await queryClient.fetchQuery(botQueryOptions(botId)));
		const homeSessionId = bot?.homeSessionId;
		if (!homeSessionId) return;
		await Promise.all([
			readSessionAhead(queryClient, homeSessionId),
			queryClient.getQueryData(botLastMessageQueryKey(homeSessionId)) === undefined ? queryClient.prefetchQuery(botLastMessageQueryOptions(homeSessionId)) : undefined,
			readChatAhead(queryClient, homeSessionId),
		]);
	};
	return withinSwitchLimit(read());
}
