import { useEffect, useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { isSubagentSpawn, type SubagentSession } from "../components/chat/subagent-team";
import { appI18n } from "../i18n";
import { STREAM_STALL_MS } from "../lib/cloud-cp/session-events-hub";
import type { CloudCpClient } from "../lib/cloud-cp/client";
import type { CloudCpClientEvent, CloudCpSubagent } from "../lib/cloud-cp/types";
import { describeCloudError } from "../lib/cloud-error-copy";
import type { ConversationSnapshot } from "../types/conversation";
import type { WorkspaceSession } from "../types/workspace";
import type { SubagentSource } from "./subagent-source";

const LIST_WORKING_POLL_MS = 2_000;
const LIST_IDLE_POLL_MS = 10_000;
const CONVERSATION_POLL_MS = 1_000;
const SAFETY_READ_MS = 60_000;
const EVENT_PAGE = 500;
const NONE: ReadonlyMap<string, SubagentSession> = new Map();
const ignore = () => undefined;

export type CloudSubagentClient = Pick<CloudCpClient,
	"subscribeSideChatEvents" | "listSubagents" | "listSideChatEvents" | "sendSideChatMessage" | "interruptSideChat" | "decideSideChatApproval" | "resolveSideChatInput">;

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

const listKey = (orgId: string | undefined, sessionId: string) => ["cloud-subagents", orgId ?? "", sessionId];

export function useCloudSubagentStarts(session: WorkspaceSession, items: ConversationSnapshot["items"] | undefined) {
	const queryClient = useQueryClient();
	const orgId = session.cloud?.orgId;
	const starts = useMemo(() => items?.filter(isSubagentSpawn).length ?? 0, [items]);
	useEffect(() => {
		if (starts > 0) void queryClient.invalidateQueries({ queryKey: listKey(orgId, session.id) });
	}, [orgId, queryClient, session.id, starts]);
}

function useSubagentStream(client: CloudSubagentClient, orgId: string, sessionId: string, id: string | undefined, setLiveId: (id?: string) => void) {
	const queryClient = useQueryClient();
	useEffect(() => {
		const subscribe = client.subscribeSideChatEvents;
		if (!id || !subscribe) return;
		const key = [...listKey(orgId, sessionId), "events", id];
		let stopped = false;
		let connection: AbortController;
		let retry: ReturnType<typeof setTimeout>;
		let watchdog: ReturnType<typeof setTimeout>;
		let delay = 1_000;
		const connect = async () => {
			connection = new AbortController();
			const { signal } = connection;
			const activity = () => {
				if (signal.aborted) return;
				clearTimeout(watchdog);
				watchdog = setTimeout(() => connection.abort(), STREAM_STALL_MS);
			};
			const after = queryClient.getQueryData<CloudCpClientEvent[]>(key)?.at(-1)?.sequence ?? 0;
			let openedAt: number | undefined;
			let sequence = after;
			const pending: CloudCpClientEvent[] = [];
			const flush = () => {
				if (stopped || !pending.length) return;
				const batch = pending.splice(0);
				queryClient.setQueryData<CloudCpClientEvent[]>(key, (events = []) => {
					const last = events.at(-1)?.sequence ?? 0;
					const added = batch.filter((event) => event.sequence > last);
					return added.length ? [...events, ...added] : undefined;
				});
			};
			await subscribe(orgId, sessionId, id, {
				after, signal, onActivity: activity,
				onOpen: () => {
					if (signal.aborted) return;
					openedAt = Date.now();
					setLiveId(id);
					activity();
				},
				onEvent: (event) => {
					if (signal.aborted || event.sequence <= sequence) return;
					sequence = event.sequence;
					pending.push(subagentChatEvent(event));
					if (pending.length === 1) queueMicrotask(flush);
				},
			}).catch(ignore);
			clearTimeout(watchdog);
			if (stopped) return;
			flush();
			setLiveId();
			delay = sequence > after || (openedAt !== undefined && Date.now() - openedAt >= 15_000) ? 1_000 : Math.min(delay * 2, SAFETY_READ_MS);
			retry = setTimeout(() => void connect(), delay);
		};
		void connect();
		return () => {
			stopped = true;
			connection.abort();
			clearTimeout(watchdog);
			setLiveId();
			clearTimeout(retry);
		};
	}, [client, id, orgId, queryClient, sessionId, setLiveId]);
}

export function useCloudSubagents(
	client: CloudSubagentClient,
	session: WorkspaceSession,
	enabled: boolean,
	viewOnly: boolean,
	toSnapshot: (session: WorkspaceSession, events: CloudCpClientEvent[]) => ConversationSnapshot,
	version?: string,
): SubagentSource {
	const [liveId, setLiveId] = useState<string>();
	const queryClient = useQueryClient();
	const orgId = session.cloud?.orgId ?? "";
	useEffect(() => {
		if (enabled && version !== undefined) void queryClient.invalidateQueries({ queryKey: listKey(orgId, session.id), exact: true });
	}, [enabled, orgId, queryClient, session.id, version]);
	return useMemo((): SubagentSource => {
		const useList = (wanted: boolean) => useQuery({
			queryKey: listKey(orgId, session.id),
			queryFn: async ({ signal }) => (await client.listSubagents(orgId, session.id, { signal })).subagents,
			enabled: enabled && wanted,
			refetchInterval: version !== undefined ? SAFETY_READ_MS : ({ state }) => state.data?.some(isUnfinished) ? LIST_WORKING_POLL_MS : LIST_IDLE_POLL_MS,
		});
		const eventsKey = (id: string | undefined) => [...listKey(orgId, session.id), "events", id];
		return {
			viewOnly,
			useSessions: (parentId) => {
				const subagents = useList(Boolean(parentId)).data;
				return useMemo(() => {
					if (!subagents) return undefined;
					const children = subagents.filter((subagent) => (subagent.parentId ?? session.id) === parentId);
					return children.length ? new Map(children.map((subagent) => [subagent.id, cloudSubagentSession(subagent)])) : NONE;
				}, [parentId, subagents]);
			},
			useConversation: (id, _hostId, mode) => {
				const queryClient = useQueryClient();
				const subagent = useList(Boolean(id)).data?.find((each) => each.id === id);
				const agent = subagent?.agent as WorkspaceSession["provider"] | undefined;
				const state = subagent?.state;
				useEffect(() => {
					if (id && state) void queryClient.invalidateQueries({ queryKey: eventsKey(id) });
				}, [id, queryClient, state]);
				const loaded = queryClient.getQueryData(eventsKey(id)) !== undefined;
				useSubagentStream(client, orgId, session.id, enabled && loaded && !mode ? id : undefined, setLiveId);
				const query = useQuery<CloudCpClientEvent[]>({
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
					enabled: enabled && Boolean(id) && mode !== "hidden",
					refetchInterval: id === liveId ? SAFETY_READ_MS : !subagent || isUnfinished(subagent) ? CONVERSATION_POLL_MS : LIST_IDLE_POLL_MS,
					structuralSharing: (old, next) => {
						const last = (value: unknown) => (value as CloudCpClientEvent[] | undefined)?.at(-1)?.sequence ?? 0;
						return last(old) > last(next) ? old : next;
					},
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
				const refresh = () => void queryClient.invalidateQueries({ queryKey: listKey(orgId, session.id) });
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
	}, [client, enabled, liveId, orgId, session, toSnapshot, version, viewOnly]);
}
