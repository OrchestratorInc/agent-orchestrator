import { hashKey, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { assistantMessageTimes, latestBotMessagePreview, shownChatMessages, type BotMessagePreview } from "../lib/bot-message-preview";
import { CLOUD_CHAT_NEWEST } from "../lib/cloud-chat-history";
import { CLOUD_PREVIEW_EVENT_TYPES, CLOUD_PROMPT_EVENT_TYPES, cloudPreviewMessages, missesPrompts } from "../lib/cloud-message-preview";
import { clientForSessionHost } from "../lib/host-clients";
import { useCloudCp } from "./useCloudCp";
import { cloudPoll } from "../lib/cloud-poll";
import { beginOrgSessionsRead } from "../lib/cloud-cp/org-sessions-hub";
import { noteFollowedReadStart, readSinceChange, useFollowOrgSessions } from "./useFollowOrgSessions";
import { toSnapshot } from "./useConversation";
import { useOrchestratorMode } from "./useOrchestratorMode";

const BOT_LAST_MESSAGE_REFETCH_MS = 10_000;
/** A Cloud orchestrator's chat is read on the control plane's pace (lib/cloud-poll). */
const CLOUD_BOT_LAST_MESSAGE_REFETCH_MS = 30_000;
/** Enough of the chat's tail that hidden reports rarely push every shown message out. */
const BOT_LAST_MESSAGE_TAIL = 20;
/** How far back, in messages, a tail of only hidden wakes looks for the last reply the chat shows. */
const HIDDEN_WAKE_LOOKBACK = 100;
/** The daemon's smallest command-output cap: the preview reads messages, never tool output. */
const BOT_LAST_MESSAGE_OUTPUT_LIMIT = 64;
/** A Cloud chat's tail, in events: a message is several, and tool calls are among them. */
const CLOUD_LAST_MESSAGE_TAIL = 100;
/** How far back, in prompts, the one that started a long reply is looked for. */
const CLOUD_PROMPT_TAIL = 50;

export const botLastMessageQueryKey = (homeSessionId: string, hostId?: string, cloudOrgId?: string) =>
	["bots", "last-message", cloudOrgId ? `cloud:${cloudOrgId}` : hostId ?? "local", homeSessionId] as const;

async function conversationPage(homeSessionId: string, hostId: string | undefined, query: { limit: number; beforeSequence?: number }, signal?: AbortSignal) {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/conversation", {
		params: { path: { sessionId: homeSessionId }, query: { ...query, outputLimit: BOT_LAST_MESSAGE_OUTPUT_LIMIT } },
		signal,
	});
	if (error) throw error;
	return toSnapshot(data as Parameters<typeof toSnapshot>[0]);
}

/**
 * The daemon's last message (this machine's or a host's), read from what the
 * chat shows: in Orchestrator V2 (`hideWakes`) not the replies of turns AO opened.
 */
async function daemonLastMessage(homeSessionId: string, hostId: string | undefined, hideWakes: boolean, signal?: AbortSignal): Promise<BotMessagePreview | null> {
	let page = await conversationPage(homeSessionId, hostId, { limit: BOT_LAST_MESSAGE_TAIL }, signal);
	let messages = shownChatMessages(page, hideWakes);
	let preview = latestBotMessagePreview(messages);
	if (!preview && hideWakes && page.hasMoreBefore) {
		// Hidden wakes filled the tail: the last reply the chat shows is further back.
		const older = await conversationPage(homeSessionId, hostId, { limit: HIDDEN_WAKE_LOOKBACK, beforeSequence: page.oldestSequence }, signal);
		page = { ...older, items: [...older.items, ...page.items], turns: [...older.turns, ...page.turns] };
		messages = shownChatMessages(page, hideWakes);
		preview = latestBotMessagePreview(messages);
	}
	if (!preview) {
		// Still nothing the chat shows: none is unread, unless older history may hold one.
		if (!hideWakes || !page.items.some((item) => item.kind === "message")) return null;
		return { text: "", at: "", fromUser: false, ...(page.hasMoreBefore ? {} : { assistantMessageTimes: [] }) };
	}
	const times = assistantMessageTimes(messages);
	// In V2, no reply on a page with older history says nothing: the session's own unread mark stands.
	return { ...preview, ...(times.length > 0 || !page.hasMoreBefore || !hideWakes ? { assistantMessageTimes: times } : {}), truncated: page.hasMoreBefore };
}

/** The updatedAt each chat's preview was last read again for, so two views of one chat share the read. */
const readForUpdate = new WeakMap<object, string>();

/**
 * The newest message a bot's chat shows (a standalone bot's or a project
 * orchestrator's): a short tail of its home session's conversation reduced by
 * {@link latestBotMessagePreview}. Null while the chat has nothing to show.
 * One in Orchestrator V2 (a Cloud one's `cloudV2`, this daemon's setting otherwise)
 * leaves out the replies its chat hides. `updatedAt` is a Cloud home session's,
 * from the session list: its chat is read again when that moves.
 */
export function useBotLastMessage(homeSessionId: string | undefined, hostId?: string, cloudOrgId?: string, cloudV2 = false, updatedAt?: string) {
	const { client: cloud, baseUrl } = useCloudCp(Boolean(cloudOrgId));
	const localV2 = useOrchestratorMode(!cloudOrgId) === "v2";
	const queryClient = useQueryClient();
	const queryKey = [...botLastMessageQueryKey(homeSessionId ?? "", hostId, cloudOrgId), cloudOrgId ? cloudV2 : localV2];
	const lastMessage = useQuery({
		queryKey,
		queryFn: async ({ signal, queryKey }): Promise<BotMessagePreview | null> => {
			if (cloudOrgId) {
				noteFollowedReadStart(queryKey);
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
			return daemonLastMessage(homeSessionId as string, hostId, localV2, signal);
		},
		enabled: Boolean(homeSessionId),
		refetchInterval: (query) => {
			if (cloudOrgId) return cloudPoll(query, homeSessionId ? CLOUD_BOT_LAST_MESSAGE_REFETCH_MS : false);
			return homeSessionId ? BOT_LAST_MESSAGE_REFETCH_MS : false;
		},
	});
	// A message in a Cloud chat moves the organization's session list version,
	// so until someone writes, it is read again as soon as the list is. Without
	// that announcement, the session's own updatedAt below says it.
	useFollowOrgSessions(baseUrl, cloudOrgId, queryKey, Boolean(cloudOrgId && homeSessionId) && lastMessage.data === null, { announcedOnly: true });
	// Then the list says when this chat moved (the session's own updatedAt), and
	// only that reads it: a change to another session does not.
	const hash = hashKey(queryKey);
	const seen = useRef({ hash, updatedAt });
	useEffect(() => {
		const previous = seen.current;
		seen.current = { hash, updatedAt };
		if (!cloudOrgId || updatedAt === undefined || previous.hash !== hash || previous.updatedAt === undefined || previous.updatedAt === updatedAt) return;
		const query = queryClient.getQueryCache().get(hash);
		if (!query || readForUpdate.get(query) === updatedAt) return;
		readForUpdate.set(query, updatedAt);
		void readSinceChange(queryClient, query.queryKey, beginOrgSessionsRead());
	}, [cloudOrgId, hash, queryClient, updatedAt]);
	return lastMessage;
}
