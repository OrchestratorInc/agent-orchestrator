import type { QueryClient } from "@tanstack/react-query";
import { type Bot, botLastMessageQueryKey, botLastMessageQueryOptions, botQueryOptions, botsQueryKey } from "../hooks/useBots";
import { conversationQueryKey, conversationQueryOptions } from "../hooks/useConversation";
import { SESSION_HOLD_LIMIT_MS } from "../hooks/useHeldSession";
import { readsChatHistory, readsSessionChatHistory } from "../hooks/useSwitchHistoryRead";
import { directSessionQueryOptions, workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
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

/**
 * Reads a local chat's history once, unless it is already read; an opened chat then draws its messages at once.
 * A session already in hand (one just read by its id) decides that itself, since the workspace list may not hold it.
 */
function readChatAhead(queryClient: QueryClient, sessionId: string, session?: WorkspaceSession): Promise<unknown> {
	if (!(session ? readsSessionChatHistory(session) : readsChatHistory(queryClient, sessionId))) return Promise.resolve();
	if (queryClient.getQueryData(conversationQueryKey(sessionId)) !== undefined) return Promise.resolve();
	return queryClient.prefetchInfiniteQuery(conversationQueryOptions(sessionId));
}

/** Reads a session by its id once, when neither the workspace list nor an earlier read holds it, and returns it. */
async function readSessionAhead(queryClient: QueryClient, sessionId: string): Promise<WorkspaceSession | undefined> {
	const listed = queryClient
		.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)
		?.flatMap((workspace) => workspace.sessions)
		.find((session) => session.id === sessionId);
	if (listed) return listed;
	const options = directSessionQueryOptions(queryClient, sessionId);
	const held = queryClient.getQueryData<WorkspaceSession>(options.queryKey);
	if (held !== undefined) return held;
	return queryClient.fetchQuery(options).catch(() => undefined);
}

/**
 * What a session a bot started needs before it opens from the bot's list: the session view and its chat.
 * The list's own row decides the chat read, since a new worker reaches that list before the workspace list.
 */
export function readBotSessionAhead(queryClient: QueryClient, sessionId: string, session?: WorkspaceSession): Promise<void> {
	return withinSwitchLimit(Promise.all([loadSessionView(), readChatAhead(queryClient, sessionId, session)]));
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
			// The chat read needs the home session first: whether it has a local chat to read is decided from it.
			readSessionAhead(queryClient, homeSessionId).then((session) => session && readChatAhead(queryClient, homeSessionId, session)),
			queryClient.getQueryData(botLastMessageQueryKey(homeSessionId)) === undefined ? queryClient.prefetchQuery(botLastMessageQueryOptions(homeSessionId)) : undefined,
		]);
	};
	return withinSwitchLimit(read());
}
