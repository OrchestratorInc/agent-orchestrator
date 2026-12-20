import { useQuery } from "@tanstack/react-query";
import { assistantMessageTimes, latestBotMessagePreview, type BotMessagePreview } from "../lib/bot-message-preview";
import { CLOUD_CHAT_NEWEST } from "../lib/cloud-chat-history";
import { CLOUD_PREVIEW_EVENT_TYPES, CLOUD_PROMPT_EVENT_TYPES, cloudPreviewMessages, missesPrompts } from "../lib/cloud-message-preview";
import { clientForSessionHost } from "../lib/host-clients";
import { useCloudCp } from "./useCloudCp";

const BOT_LAST_MESSAGE_REFETCH_MS = 10_000;
/** Enough of the chat's tail that hidden reports rarely push every shown message out. */
const BOT_LAST_MESSAGE_TAIL = 20;
/** The daemon's smallest command-output cap: the preview reads messages, never tool output. */
const BOT_LAST_MESSAGE_OUTPUT_LIMIT = 64;
/** A Cloud chat's tail, in events: a message is several, and tool calls are among them. */
const CLOUD_LAST_MESSAGE_TAIL = 100;
/** How far back, in prompts, the one that started a long reply is looked for. */
const CLOUD_PROMPT_TAIL = 50;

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
		const messages = data?.messages ?? [];
		const preview = latestBotMessagePreview(messages);
		if (!preview) return null;
		return {
			...preview,
			assistantMessageTimes: assistantMessageTimes(messages),
			truncated: Boolean(data?.hasMoreBefore),
		};
	},
});

/**
 * The newest message a bot's chat shows (a standalone bot's or a project
 * orchestrator's): a short tail of its home session's conversation reduced by
 * {@link latestBotMessagePreview}. Null while the chat has nothing to show.
 * A Cloud one in Orchestrator V2 (`cloudV2`) leaves out the replies its chat hides.
 */
export function useBotLastMessage(homeSessionId: string | undefined, hostId?: string, cloudOrgId?: string, cloudV2 = false) {
	const { client: cloud } = useCloudCp(Boolean(cloudOrgId));
	return useQuery({
		queryKey: [...botLastMessageQueryKey(homeSessionId ?? "", hostId, cloudOrgId), cloudV2],
		queryFn: async ({ signal }): Promise<BotMessagePreview | null> => {
			if (cloudOrgId) {
				const tail = await cloud.listChatEvents(cloudOrgId, homeSessionId as string, { before: CLOUD_CHAT_NEWEST, limit: CLOUD_LAST_MESSAGE_TAIL, types: CLOUD_PREVIEW_EVENT_TYPES }, { signal });
				// A control plane that cannot read back from the end answers with the
				// chat's start, without hasOlder: that is no preview.
				const readsBack = tail.hasOlder !== undefined;
				if (readsBack) {
					let events = tail.events;
					if (cloudV2 && tail.hasOlder && missesPrompts(events)) {
						// A long reply can push its own prompt out of the tail.
						const prompts = await cloud.listChatEvents(cloudOrgId, homeSessionId as string, { before: events[0]!.sequence, limit: CLOUD_PROMPT_TAIL, types: CLOUD_PROMPT_EVENT_TYPES }, { signal });
						events = [...prompts.events, ...events];
					}
					const messages = cloudPreviewMessages(events, cloudV2);
					const preview = latestBotMessagePreview(messages);
					if (preview) return { ...preview, assistantMessageTimes: assistantMessageTimes(messages), truncated: tail.hasOlder };
				}
				// Nothing to show there: whether someone wrote to it at all, which is
				// what its page asks (a new orchestrator opens on its setup). An older
				// control plane ignores the type filter, so it is applied here as well.
				const page = await cloud.listChatEvents(cloudOrgId, homeSessionId as string, { after: 0, limit: 50, types: ["chat.user_message"] }, { signal });
				const first = page.events.find((event) => event.type === "chat.user_message");
				// A tail that was read and shows nothing has nothing unread either: the
				// session's own activity there is wakes its chat hides.
				return first ? { text: "", at: first.createdAt, fromUser: true, ...(readsBack ? { assistantMessageTimes: [] } : {}) } : null;
			}
			return botLastMessageQueryOptions(homeSessionId as string, hostId).queryFn({ signal });
		},
		enabled: Boolean(homeSessionId),
		refetchInterval: homeSessionId ? BOT_LAST_MESSAGE_REFETCH_MS : false,
	});
}
