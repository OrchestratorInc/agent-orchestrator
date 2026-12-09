import { useQuery } from "@tanstack/react-query";
import { latestBotMessagePreview, type BotMessagePreview } from "../lib/bot-message-preview";
import { clientForSessionHost } from "../lib/host-clients";

const BOT_LAST_MESSAGE_REFETCH_MS = 10_000;
/** Enough of the chat's tail that hidden reports rarely push every shown message out. */
const BOT_LAST_MESSAGE_TAIL = 20;
/** The daemon's smallest command-output cap: the preview reads messages, never tool output. */
const BOT_LAST_MESSAGE_OUTPUT_LIMIT = 64;

export const botLastMessageQueryKey = (homeSessionId: string, hostId?: string) => ["bots", "last-message", hostId ?? "local", homeSessionId] as const;

/**
 * The newest message a bot's chat shows (a standalone bot's or a project
 * orchestrator's): a short tail of its home session's conversation reduced by
 * {@link latestBotMessagePreview}. Null while the chat has nothing to show.
 */
export function useBotLastMessage(homeSessionId: string | undefined, hostId?: string) {
	return useQuery({
		queryKey: botLastMessageQueryKey(homeSessionId ?? "", hostId),
		queryFn: async ({ signal }): Promise<BotMessagePreview | null> => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/conversation", {
				params: { path: { sessionId: homeSessionId as string }, query: { limit: BOT_LAST_MESSAGE_TAIL, outputLimit: BOT_LAST_MESSAGE_OUTPUT_LIMIT } },
				signal,
			});
			if (error) throw error;
			return latestBotMessagePreview(data?.messages ?? []) ?? null;
		},
		enabled: Boolean(homeSessionId),
		refetchInterval: homeSessionId ? BOT_LAST_MESSAGE_REFETCH_MS : false,
	});
}
