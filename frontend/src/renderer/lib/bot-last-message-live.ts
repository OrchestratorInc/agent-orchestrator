import { hashKey, type InfiniteData, type QueryClient } from "@tanstack/react-query";
import { conversationQueryKey, isSeededConversationSnapshot } from "../hooks/useConversation";
import { cloudSessionsQueryKey, sharedCloudWorkspacesQueryKey } from "../hooks/useWorkspaceQuery";
import type { ConversationSnapshot } from "../types/conversation";
import type { WorkspaceSummary } from "../types/workspace";
import { cloudChatEventsKey } from "./cloud-chat-history";
import type { CloudCpClientEvent, CloudCpSession } from "./cloud-cp/types";

/** The least time between two reads of one row, so a burst of changes is one read. */
const ROW_READ_MS = 250;
/** The same while the agent works and the change is probably no message (a tool call starting, its output growing). */
const ROW_QUIET_READ_MS = 5_000;

export const botLastMessageQueryRoot = ["bots", "last-message"] as const;

export const botLastMessageQueryKey = (homeSessionId: string, hostId?: string, cloudOrgId?: string) =>
	[...botLastMessageQueryRoot, cloudOrgId ? `cloud:${cloudOrgId}` : hostId ?? "local", homeSessionId] as const;

/** What the event transport answers for the rows: whether a chat's rows are pushed to it, and whether a machine's events arrive. */
type RowEvents = {
	pushesChat: (sessionId: string, hostId?: string) => boolean;
	delivering: (hostId?: string) => boolean;
};
const rowEvents = new WeakMap<QueryClient, RowEvents>();

/** Whether a machine's events keep its rows current, so the poll is only a fallback. */
export function botRowsFollowEvents(queryClient: QueryClient, hostId?: string): boolean {
	return rowEvents.get(queryClient)?.delivering(hostId) ?? false;
}

/** The newest page of a chat that is open, or whose rows the stream still pushes: what the chat itself shows. */
export function heldBotChat(queryClient: QueryClient, sessionId: string, hostId?: string): ConversationSnapshot | undefined {
	const query = queryClient.getQueryCache().get<InfiniteData<ConversationSnapshot>>(hashKey(conversationQueryKey(sessionId, hostId)));
	const page = query?.state.data?.pages[0];
	if (!query || !page || isSeededConversationSnapshot(page)) return undefined;
	const { status, isInvalidated, fetchStatus, fetchMeta } = query.state;
	const olderPageFailed = status === "error" && fetchMeta?.fetchMore?.direction === "forward";
	if (isInvalidated && fetchStatus === "idle" && !olderPageFailed) return undefined;
	if (query.isActive()) return page;
	const events = rowEvents.get(queryClient);
	return !isInvalidated && events?.delivering(hostId) && events.pushesChat(sessionId, hostId) ? page : undefined;
}

/** The events an open Cloud chat holds. */
export function heldCloudBotChat(queryClient: QueryClient, orgId: string, sessionId: string): CloudCpClientEvent[] | undefined {
	const query = queryClient.getQueryCache().get<CloudCpClientEvent[]>(hashKey(cloudChatEventsKey(orgId, sessionId)));
	return query?.isActive() ? query.state.data : undefined;
}

type ChatNotice = { chatDelta?: unknown; activity?: unknown };

/**
 * Keeps the sidebar's last messages current from what the app already receives,
 * with one cache listener for every row: an open chat's own updates, each
 * machine's change notices for the closed ones, and Cloud's session list. Text
 * still being streamed into a closed chat reads nothing; the change that ends it does.
 */
export function followBotLastMessages(queryClient: QueryClient, events: RowEvents, invalidate: (queryKey: readonly unknown[]) => void) {
	rowEvents.set(queryClient, events);
	type Row = { readAt: number; due: number; timer?: ReturnType<typeof setTimeout>; streaming?: boolean; activity?: string };
	const rows = new Map<string, Row>();
	const cloudActivity = new Map<string, string>();

	const isShown = (queryKey: readonly unknown[]) => queryClient.getQueryCache().find({ queryKey, exact: false, type: "active" }) !== undefined;
	const rowFor = (queryKey: readonly unknown[]): Row => {
		const id = queryKey.join("\0");
		let row = rows.get(id);
		if (!row) rows.set(id, row = { readAt: Number.NEGATIVE_INFINITY, due: 0 });
		return row;
	};
	const read = (queryKey: readonly unknown[], row: Row, spacing: number) => {
		const now = performance.now();
		const due = Math.max(now, row.readAt + spacing);
		if (row.timer !== undefined) {
			if (row.due <= due) return;
			clearTimeout(row.timer);
		}
		const run = () => {
			row.timer = undefined;
			row.readAt = performance.now();
			invalidate(queryKey);
		};
		if (due <= now) {
			run();
			return;
		}
		row.due = due;
		row.timer = setTimeout(run, due - now);
	};
	const changed = (queryKey: readonly unknown[]) => {
		if (isShown(queryKey)) read(queryKey, rowFor(queryKey), ROW_READ_MS);
	};
	const cloudSessionSeen = (orgId: string, sessionId: string, activity: string) => {
		const id = `${orgId}\0${sessionId}`;
		const before = cloudActivity.get(id);
		cloudActivity.set(id, activity);
		if (before !== undefined && before !== activity) changed(botLastMessageQueryKey(sessionId, undefined, orgId));
	};

	const stopWatching = queryClient.getQueryCache().subscribe((event) => {
		if (event.type !== "updated" || event.action.type !== "success") return;
		const { queryKey } = event.query;
		const [root, first, second] = queryKey;
		if (root === "conversation" && typeof first === "string" && queryKey.length === 2) {
			if (heldBotChat(queryClient, first)) changed(botLastMessageQueryKey(first));
		} else if (root === "remote-conversation" && typeof first === "string" && typeof second === "string") {
			if (heldBotChat(queryClient, second, first)) changed(botLastMessageQueryKey(second, first));
		} else if (root === "cloud-chat-events" && typeof first === "string" && typeof second === "string") {
			if (event.query.isActive()) changed(botLastMessageQueryKey(second, undefined, first));
		} else if (root === cloudSessionsQueryKey[0]) {
			for (const session of (event.query.state.data as CloudCpSession[] | undefined) ?? []) {
				if (session.kind === "orchestrator") cloudSessionSeen(session.orgId, session.id, session.activityState);
			}
		} else if (root === sharedCloudWorkspacesQueryKey[0]) {
			for (const workspace of (event.query.state.data as WorkspaceSummary[] | undefined) ?? []) {
				for (const session of workspace.sessions) {
					if (session.kind === "orchestrator" && session.cloud) cloudSessionSeen(session.cloud.orgId, session.id, session.activity?.state ?? "");
				}
			}
		}
	});

	return {
		/** A machine said this session changed: its chat (`chatDelta` for streamed text alone), or what the session is doing. */
		notice(sessionId: string, hostId: string | undefined, { chatDelta, activity }: ChatNotice) {
			const queryKey = botLastMessageQueryKey(sessionId, hostId);
			if (chatDelta === true && rows.get(queryKey.join("\0"))?.streaming) return;
			if (!isShown(queryKey) || heldBotChat(queryClient, sessionId, hostId)) return;
			const row = rowFor(queryKey);
			if (chatDelta === true) {
				row.streaming = true;
				return;
			}
			const turned = typeof activity === "string" && activity !== row.activity;
			if (turned) row.activity = activity;
			const quiet = row.activity === "active" && !turned && !row.streaming;
			row.streaming = false;
			read(queryKey, row, quiet ? ROW_QUIET_READ_MS : ROW_READ_MS);
		},
		/** Changes may have been missed: every row of this machine is read again. */
		readAgain(hostId?: string) {
			const queryKey = [...botLastMessageQueryRoot, hostId ?? "local"];
			if (isShown(queryKey)) invalidate(queryKey);
		},
		stop() {
			stopWatching();
			for (const row of rows.values()) clearTimeout(row.timer);
			rows.clear();
			if (rowEvents.get(queryClient) === events) rowEvents.delete(queryClient);
		},
	};
}
