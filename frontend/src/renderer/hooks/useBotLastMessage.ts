import { useQuery } from "@tanstack/react-query";
import { latestBotMessagePreview, type BotMessagePreview } from "../lib/bot-message-preview";
import { clientForSessionHost } from "../lib/host-clients";
import { useCloudCp } from "./useCloudCp";
import { cloudPoll } from "../lib/cloud-poll";
import { noteFollowedReadStart, useFollowOrgSessions } from "./useFollowOrgSessions";

const BOT_LAST_MESSAGE_REFETCH_MS = 10_000;
/** A Cloud orchestrator's chat is read on the control plane's pace (lib/cloud-poll). */
const CLOUD_BOT_LAST_MESSAGE_REFETCH_MS = 30_000;
/** Enough of the chat's tail that hidden reports rarely push every shown message out. */
const BOT_LAST_MESSAGE_TAIL = 20;
/** The daemon's smallest command-output cap: the preview reads messages, never tool output. */
const BOT_LAST_MESSAGE_OUTPUT_LIMIT = 64;

export const botLastMessageQueryKey = (homeSessionId: string, hostId?: string, cloudOrgId?: string) =>
	["bots", "last-message", cloudOrgId ? `cloud:${cloudOrgId}` : hostId ?? "local", homeSessionId] as const;

/** The daemon's last-message query (this machine's or a host's), for callers that read it outside a component (the bot page's loader). */
export const botLastMessageQueryOptions = (homeSessionId: string, hostId?: string) => ({
	queryKey: botLastMessageQueryKey(homeSessionId, hostId),
	queryFn: async ({ signal }: { signal?: AbortSignal }): Promise<BotMessagePreview | null> => {
		const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/conversation", {
			params: { path: { sessionId: homeSessionId }, query: { limit: BOT_LAST_MESSAGE_TAIL, outputLimit: BOT_LAST_MESSAGE_OUTPUT_LIMIT } },
			signal,
		});
		if (error) throw error;
		return latestBotMessagePreview(data?.messages ?? []) ?? null;
	},
});

/**
 * The newest message a bot's chat shows (a standalone bot's or a project
 * orchestrator's): a short tail of its home session's conversation reduced by
 * {@link latestBotMessagePreview}. Null while the chat has nothing to show.
 */
export function useBotLastMessage(homeSessionId: string | undefined, hostId?: string, cloudOrgId?: string) {
	const { client: cloud, baseUrl } = useCloudCp(Boolean(cloudOrgId));
	const lastMessage = useQuery({
		queryKey: botLastMessageQueryKey(homeSessionId ?? "", hostId, cloudOrgId),
		queryFn: async ({ signal, queryKey }): Promise<BotMessagePreview | null> => {
			if (cloudOrgId) {
				noteFollowedReadStart(queryKey);
				// A Cloud orchestrator's chat: whether someone wrote to it yet, which
				// is what its page asks (a new orchestrator opens on its setup). An
				// older control plane ignores the type filter, so it is applied here
				// as well.
				const page = await cloud.listChatEvents(cloudOrgId, homeSessionId as string, { after: 0, limit: 50, types: ["chat.user_message"] }, { signal });
				const first = page.events.find((event) => event.type === "chat.user_message");
				return first ? { text: "", at: first.createdAt, fromUser: true } : null;
			}
			return botLastMessageQueryOptions(homeSessionId as string, hostId).queryFn({ signal });
		},
		enabled: Boolean(homeSessionId),
		refetchInterval: (query) => {
			if (cloudOrgId) return cloudPoll(query, homeSessionId ? CLOUD_BOT_LAST_MESSAGE_REFETCH_MS : false);
			return homeSessionId ? BOT_LAST_MESSAGE_REFETCH_MS : false;
		},
	});
	// A message in a Cloud chat moves the organization's session list version,
	// so until someone writes, it is read again as soon as the list is.
	useFollowOrgSessions(baseUrl, cloudOrgId, botLastMessageQueryKey(homeSessionId ?? "", hostId, cloudOrgId), Boolean(cloudOrgId && homeSessionId) && lastMessage.data === null);
	return lastMessage;
}
