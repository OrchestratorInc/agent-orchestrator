import { type QueryClient, useQuery, useQueryClient } from "@tanstack/react-query";
import { assistantMessageTimes, latestBotMessagePreview, shownChatMessages, type BotMessagePreview, type SessionTitleOf } from "../lib/bot-message-preview";
import { botLastMessageQueryKey, botRowsFollowEvents, heldBotChat, heldCloudBotChat } from "../lib/bot-last-message-live";
import { botRowWork } from "../lib/bot-row-work";
import { CLOUD_CHAT_NEWEST, cloudChatHistoryPartial } from "../lib/cloud-chat-history";
import { CLOUD_PREVIEW_EVENT_TYPES, CLOUD_PROMPT_EVENT_TYPES, cloudPreviewMessages, cloudPreviewPage, missesPrompts } from "../lib/cloud-message-preview";
import type { CloudCpOrganization, CloudCpSession } from "../lib/cloud-cp/types";
import { clientForSessionHost } from "../lib/host-clients";
import { listedSessions } from "../lib/listed-session";
import { CLOUD_LINK_HOST } from "../lib/session-links";
import type { WorkspaceSummary } from "../types/workspace";
import { cloudOrgQueryKey } from "./useCloudOrg";
import { useCloudCp } from "./useCloudCp";
import { toSnapshot } from "./useConversation";
import { machineIdQueryOptions } from "./useHostMove";
import { useOrchestratorMode } from "./useOrchestratorMode";
import { cachedRemoteWorkspaces, cloudSessionsQueryKey, sharedCloudWorkspacesQueryKey, workspaceQueryKeyForHost } from "./useWorkspaceQuery";

/** While nothing else says a chat changed: its machine's events are down, or it is a closed Cloud chat. */
const BOT_LAST_MESSAGE_REFETCH_MS = 10_000;
/** A safety net under the events that keep the row current (lib/bot-last-message-live.ts). */
const BOT_LAST_MESSAGE_FALLBACK_MS = 60_000;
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
/** The newest events of an open Cloud chat its preview is read from: streamed text is many. */
const CLOUD_HELD_TAIL = 500;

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
 * A chat that is open answers from its own page, without a request. `kept` is what
 * the row shows now: it stands while that page holds no message the chat shows.
 */
async function daemonLastMessage(homeSessionId: string, hostId: string | undefined, hideWakes: boolean, queryClient: QueryClient, titleOf: SessionTitleOf, kept: BotMessagePreview | null | undefined, signal?: AbortSignal): Promise<BotMessagePreview | null> {
	const held = heldBotChat(queryClient, homeSessionId, hostId);
	let page = held ?? await conversationPage(homeSessionId, hostId, { limit: BOT_LAST_MESSAGE_TAIL }, signal);
	let messages = shownChatMessages(page, hideWakes);
	let preview = latestBotMessagePreview(messages, titleOf);
	const work = botRowWork(page, hideWakes);
	if (!preview && held?.hasMoreBefore && kept?.text) return { ...kept, work };
	if (!preview && hideWakes && page.hasMoreBefore) {
		// Hidden wakes filled the tail: the last reply the chat shows is further back.
		const older = await conversationPage(homeSessionId, hostId, { limit: HIDDEN_WAKE_LOOKBACK, beforeSequence: page.oldestSequence }, signal);
		page = { ...older, items: [...older.items, ...page.items], turns: [...older.turns, ...page.turns] };
		messages = shownChatMessages(page, hideWakes);
		preview = latestBotMessagePreview(messages, titleOf);
	}
	if (!preview) {
		// Still nothing the chat shows: none is unread, unless older history may hold one.
		if (!hideWakes || !page.items.some((item) => item.kind === "message")) return null;
		return { text: "", at: "", fromUser: false, ...(page.hasMoreBefore ? {} : { assistantMessageTimes: [] }) };
	}
	const times = assistantMessageTimes(messages);
	// In V2, no reply on a page with older history says nothing: the session's own unread mark stands.
	return { ...preview, ...(times.length > 0 || !page.hasMoreBefore || !hideWakes ? { assistantMessageTimes: times } : {}), truncated: page.hasMoreBefore, work };
}

/**
 * Titles for the sessions a preview links to, from the lists the sidebar already read: the place a link names, else
 * the chat's own (`source`, a machine or Cloud). `cloud` is the account to read Cloud's for: another account's lists
 * can still be cached. A shared bot's own organization is not that account's.
 */
function sessionTitleOf(queryClient: QueryClient, source: string | undefined, cloud: { baseUrl: string; userId: string }): SessionTitleOf {
	const listsOf = (machine?: string) => (machine ? cachedRemoteWorkspaces(queryClient, machine) : undefined)
		?? queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(machine)) ?? [];
	return (target) => {
		const inCloud = (target.hostId ?? source) === CLOUD_LINK_HOST;
		const workspaces = inCloud
			? queryClient.getQueryData<WorkspaceSummary[]>([...sharedCloudWorkspacesQueryKey, cloud.baseUrl, cloud.userId]) ?? []
			: target.hostId ? [...listsOf(), ...listsOf(target.hostId)] : listsOf(source);
		const listed = listedSessions(target, workspaces, queryClient.getQueryData(machineIdQueryOptions.queryKey))[0]?.session;
		if (listed || !inCloud) return listed?.title;
		const org = queryClient.getQueryData<CloudCpOrganization>([...cloudOrgQueryKey, cloud.baseUrl, cloud.userId]);
		return queryClient.getQueryData<CloudCpSession[]>([...cloudSessionsQueryKey, cloud.baseUrl, org?.id ?? ""])?.find((session) => session.id === target.sessionId)?.displayName;
	};
}

/**
 * The newest message a bot's chat shows (a standalone bot's or a project
 * orchestrator's): a short tail of its home session's conversation reduced by
 * {@link latestBotMessagePreview}. Null while the chat has nothing to show.
 * One in Orchestrator V2 (a Cloud one's `cloudV2`, this daemon's setting otherwise)
 * leaves out the replies its chat hides.
 */
export function useBotLastMessage(homeSessionId: string | undefined, hostId?: string, cloudOrgId?: string, cloudV2 = false) {
	const { client: cloud, baseUrl, userId } = useCloudCp(Boolean(cloudOrgId));
	const queryClient = useQueryClient();
	const localV2 = useOrchestratorMode(!cloudOrgId) === "v2";
	const queryKey = [...botLastMessageQueryKey(homeSessionId ?? "", hostId, cloudOrgId), cloudOrgId ? cloudV2 : localV2, ...(cloudOrgId ? [userId] : [])];
	return useQuery({
		queryKey,
		queryFn: async ({ signal }): Promise<BotMessagePreview | null> => {
			const titleOf = sessionTitleOf(queryClient, cloudOrgId ? CLOUD_LINK_HOST : hostId, { baseUrl, userId });
			if (cloudOrgId) {
				const held = heldCloudBotChat(queryClient, cloudOrgId, homeSessionId as string);
				if (held) {
					const recent = held.slice(-CLOUD_HELD_TAIL);
					const events = cloudV2 && recent.length < held.length && missesPrompts(recent) ? held : recent;
					const truncated = events.length < held.length || cloudChatHistoryPartial(queryClient, cloudOrgId, homeSessionId as string);
					if (!cloudV2 || !truncated || !missesPrompts(events)) {
						const messages = cloudPreviewMessages(events, cloudV2);
						const preview = latestBotMessagePreview(messages, titleOf);
						if (preview) return { ...preview, assistantMessageTimes: assistantMessageTimes(messages), truncated, work: botRowWork(cloudPreviewPage(events, cloudV2), cloudV2) };
					}
				}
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
					const preview = latestBotMessagePreview(messages, titleOf);
					if (preview) return { ...preview, assistantMessageTimes: assistantMessageTimes(messages), truncated: tail.hasOlder, work: botRowWork(cloudPreviewPage(events, cloudV2), cloudV2) };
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
			return daemonLastMessage(homeSessionId as string, hostId, localV2, queryClient, titleOf, queryClient.getQueryData<BotMessagePreview | null>(queryKey), signal);
		},
		enabled: Boolean(homeSessionId),
		refetchInterval: () => !homeSessionId ? false : !cloudOrgId && botRowsFollowEvents(queryClient, hostId) ? BOT_LAST_MESSAGE_FALLBACK_MS : BOT_LAST_MESSAGE_REFETCH_MS,
	});
}
