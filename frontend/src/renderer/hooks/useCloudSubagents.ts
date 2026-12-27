import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isSubagentSpawn, type SubagentSession } from "../components/chat/subagent-team";
import { appI18n } from "../i18n";
import type { CloudCpClient } from "../lib/cloud-cp/client";
import type { CloudCpClientEvent, CloudCpSubagent } from "../lib/cloud-cp/types";
import { describeCloudError } from "../lib/cloud-error-copy";
import { cloudPoll } from "../lib/cloud-poll";
import type { ConversationSnapshot } from "../types/conversation";
import type { WorkspaceSession } from "../types/workspace";
import type { SubagentSource } from "./subagent-source";

const LIST_WORKING_POLL_MS = 2_000;
/** Nothing works: a start, a message or a stop reads the list at once, so this only catches what another view did. */
const LIST_IDLE_POLL_MS = 30_000;
const CONVERSATION_POLL_MS = 1_000;
const EVENT_PAGE = 500;
const NONE: ReadonlyMap<string, SubagentSession> = new Map();
const ignore = () => undefined;

export type CloudSubagentClient = Pick<CloudCpClient,
	"listSubagents" | "listSideChatEvents" | "sendSideChatMessage" | "interruptSideChat" | "decideSideChatApproval" | "resolveSideChatInput">;

export function cloudSubagentSession(subagent: CloudCpSubagent): SubagentSession {
	const working = subagent.state === "working";
	const stopped = !["working", "needs_input", "done"].includes(subagent.state);
	return {
		id: subagent.id, createdAt: subagent.createdAt, displayName: subagent.name, harness: subagent.agent,
		model: subagent.model || undefined, isTerminated: subagent.ended === true, workspacePublished: false,
		displayStatus: stopped ? "Interrupted" : subagent.state === "needs_input" ? "Needs input" : working ? "Working" : "Idle",
		status: subagent.state === "needs_input" ? "needs_input" : working ? "working" : "idle",
		activity: { state: working ? "active" : "idle", lastActivityAt: subagent.updatedAt },
	};
}

function subagentChatEvent(event: CloudCpClientEvent): CloudCpClientEvent {
	const payload = event.payload as Record<string, unknown>;
	return {
		...event,
		type: event.type.replace(/^side_chat\./, "chat."),
		payload: { ...payload, turnId: payload.sideTurnId, ...(payload.fromAgent === true ? { origin: "automation" } : {}) },
	};
}

const isUnfinished = ({ state }: CloudCpSubagent) => state === "working" || state === "needs_input";

const cloudSubagentsQueryKey = (orgId: string | undefined, sessionId: string) => ["cloud-subagents", orgId ?? "", sessionId];

export function useCloudSubagentStarts(session: WorkspaceSession, items: ConversationSnapshot["items"] | undefined) {
	const queryClient = useQueryClient();
	const orgId = session.cloud?.orgId;
	const starts = useMemo(() => items?.filter(isSubagentSpawn).length ?? 0, [items]);
	useEffect(() => {
		if (starts > 0) void queryClient.invalidateQueries({ queryKey: cloudSubagentsQueryKey(orgId, session.id) });
	}, [orgId, queryClient, session.id, starts]);
}

export function useCloudSubagents(
	client: CloudSubagentClient,
	session: WorkspaceSession,
	enabled: boolean,
	viewOnly: boolean,
	toSnapshot: (session: WorkspaceSession, events: CloudCpClientEvent[]) => ConversationSnapshot,
): SubagentSource {
	return useMemo((): SubagentSource => {
		const orgId = session.cloud?.orgId ?? "";
		const useList = (wanted: boolean) => useQuery({
			queryKey: cloudSubagentsQueryKey(orgId, session.id),
			queryFn: async ({ signal }) => (await client.listSubagents(orgId, session.id, { signal })).subagents,
			enabled: enabled && wanted,
			// In a chat someone has open, in place of a push it does not have yet.
			refetchInterval: (query) => query.state.data?.some(isUnfinished)
				? cloudPoll(query, LIST_WORKING_POLL_MS, { userDriven: true })
				: cloudPoll(query, LIST_IDLE_POLL_MS),
		}).data;
		const eventsKey = (id: string | undefined) => [...cloudSubagentsQueryKey(orgId, session.id), "events", id];
		return {
			viewOnly,
			useSessions: (parentId) => {
				const subagents = useList(Boolean(parentId));
				return useMemo(() => {
					const children = subagents?.filter((subagent) => (subagent.parentId ?? session.id) === parentId);
					return children?.length ? new Map(children.map((subagent) => [subagent.id, cloudSubagentSession(subagent)])) : NONE;
				}, [parentId, subagents]);
			},
			useConversation: (id) => {
				const queryClient = useQueryClient();
				const subagent = useList(Boolean(id))?.find((each) => each.id === id);
				const agent = subagent?.agent as WorkspaceSession["provider"] | undefined;
				const state = subagent?.state;
				useEffect(() => {
					if (id && state) void queryClient.invalidateQueries({ queryKey: eventsKey(id) });
				}, [id, queryClient, state]);
				const query = useQuery({
					queryKey: eventsKey(id),
					queryFn: async ({ queryKey, signal }) => {
						let events = queryClient.getQueryData<CloudCpClientEvent[]>(queryKey) ?? [];
						for (;;) {
							const after = events.at(-1)?.sequence ?? 0;
							const page = await client.listSideChatEvents(orgId, session.id, id!, { after, limit: EVENT_PAGE }, { signal });
							const added = page.events.filter((event) => event.sequence > after).map(subagentChatEvent);
							if (added.length === 0) return events;
							events = [...events, ...added];
							if (!page.hasMore) return events;
						}
					},
					enabled: enabled && Boolean(id),
					refetchInterval: (query) => !subagent || isUnfinished(subagent)
						? cloudPoll(query, CONVERSATION_POLL_MS, { userDriven: true })
						: cloudPoll(query, LIST_IDLE_POLL_MS),
					structuralSharing: false,
				});
				const snapshot = useMemo(
					() => id && query.data ? toSnapshot({ ...session, id, provider: agent ?? session.provider }, query.data) : undefined,
					[agent, id, query.data, session],
				);
				useCloudSubagentStarts(session, snapshot?.items);
				return {
					snapshot,
					error: query.error ? describeCloudError(query.error, appI18n.t, query.error.message).summary : undefined,
					hasOlder: false,
					isLoadingOlder: false,
					loadOlder: ignore,
				};
			},
			useCommands: (id, _hostId, activeTurnId) => {
				const queryClient = useQueryClient();
				const [stoppedTurnId, setStoppedTurnId] = useState<string>();
				const refresh = () => void queryClient.invalidateQueries({ queryKey: cloudSubagentsQueryKey(orgId, session.id) });
				const command = useMutation({ mutationFn: (run: () => Promise<unknown>) => run(), onSettled: refresh });
				const { mutate, mutateAsync } = command;
				return {
					busy: command.isPending,
					error: command.error ? describeCloudError(command.error, appI18n.t, command.error.message).summary : undefined,
					send: ({ text, clientMessageId }) =>
						mutateAsync(() => client.sendSideChatMessage(orgId, session.id, id, { text }, { idempotencyKey: clientMessageId })),
					interrupt: () => {
						setStoppedTurnId(activeTurnId);
						mutate(() => client.interruptSideChat(orgId, session.id, id), { onError: () => setStoppedTurnId(undefined) });
					},
					stoppingTurn: activeTurnId !== undefined && stoppedTurnId === activeTurnId,
					resolve: (requestId, decisionId) => mutate(() => client.decideSideChatApproval(orgId, session.id, id, requestId, decisionId)),
					resolveInput: (requestId, action, content) =>
						client.resolveSideChatInput(orgId, session.id, id, requestId, { action, ...(content ? { content } : {}) }).finally(refresh),
					pendingAcceptedTurnId: undefined,
					acknowledgeAcceptedTurn: ignore,
				};
			},
		};
	}, [client, enabled, session, toSnapshot, viewOnly]);
}
