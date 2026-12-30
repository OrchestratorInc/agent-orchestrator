import type { QueryClient } from "@tanstack/react-query";
import { isPlaceholderText, withoutWakeTag } from "../../../../packages/shared/chat/wake-tags";
import { CLOUD_CHAT_NEWEST } from "../../../../packages/shared/cloud/chat-history";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { components } from "../../api/schema";
import { liveCloudOrchestrator } from "../hooks/useCloudOrchestratorModel";
import { cloudProjectsQueryKey, cloudSessionsQueryKey } from "../hooks/useWorkspaceQuery";
import { apiClient } from "./api-client";
import type { CloudCpClient, CloudCpClientEvent, CloudCpProject, CloudCpSession } from "./cloud-cp";
import { CloudCpError } from "./cloud-cp/errors";
import { createRendererCloudCpClient } from "./cloud-cp/renderer-client";

type Outcome = Pick<components["schemas"]["RecordCloudBotMentionRequest"], "status" | "reason" | "text" | "sequence">;
type PendingMention = components["schemas"]["CloudBotMentionView"];
type EventsClient = Pick<CloudCpClient, "listChatEvents">;

export type CloudBotTarget = { projectId: string; orgId: string; sessionId: string; baseUrl: string; paused: boolean };

export const cloudBotMentionsQueryKey = ["cloud-bot-mentions"] as const;

const PAGE = 500;
const MAX_MESSAGE_BYTES = 65_536;
// The daemon gives up on a send it has not heard about after a minute.
const SEND_DEADLINE_MS = 45_000;
const TURN_ENDS = ["chat.turn_completed", "chat.turn_interrupted", "chat.turn_aborted"];
const PROGRESS_EVENTS = [...TURN_ENDS, "chat.turn_steered", "chat.input_requested", "chat.input_resolved", "chat.approval_requested", "chat.approval_decided"];
const REPLY_EVENTS = ["chat.assistant_delta", "chat.activity", "chat.approval_requested", "chat.input_requested"];
const TOOL_KINDS = ["command", "file_change", "mcp_tool"];

const payloadOf = (event: CloudCpClientEvent) => event.payload as Record<string, unknown>;

export function cloudMentionText(text: string): string {
	return `[The user wrote this in another of their Orchestrator chats and mentioned you there. Your final reply is copied back to that chat, so make it stand on its own. File paths in the message may belong to another computer.]\n\n${text}`;
}

export function cloudMentionTooLong(text: string): boolean {
	return new TextEncoder().encode(cloudMentionText(text)).length > MAX_MESSAGE_BYTES;
}

export function cloudBotTarget(queryClient: QueryClient, orgId: string, projectId: string): CloudBotTarget | undefined {
	for (const [key, sessions] of queryClient.getQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey })) {
		const session = key[2] === orgId ? liveCloudOrchestrator(sessions, projectId) : undefined;
		if (session?.interfaceMode !== "chat") continue;
		const baseUrl = String(key[1]);
		const project = queryClient.getQueryData<CloudCpProject[]>([...cloudProjectsQueryKey, baseUrl, orgId])?.find(({ id }) => id === projectId);
		return { projectId, orgId, sessionId: session.id, baseUrl, paused: project?.config.paused === true };
	}
	return undefined;
}

function openRequests(events: readonly CloudCpClientEvent[]): CloudCpClientEvent[] {
	const open = new Map<unknown, CloudCpClientEvent>();
	for (const event of events) {
		const { requestId, turnId } = payloadOf(event);
		if (event.type === "chat.input_requested" || event.type === "chat.approval_requested") open.set(requestId, event);
		else if (event.type === "chat.input_resolved" || event.type === "chat.approval_decided") open.delete(requestId);
		else if (TURN_ENDS.includes(event.type)) {
			for (const [id, request] of open) if (payloadOf(request).turnId === turnId && !payloadOf(request).async) open.delete(id);
		}
	}
	return [...open.values()];
}

async function awaitsUser(client: EventsClient, { orgId, sessionId }: CloudBotTarget, signal: AbortSignal): Promise<boolean> {
	const page = await client.listChatEvents(orgId, sessionId, { before: CLOUD_CHAT_NEWEST, limit: PAGE, types: PROGRESS_EVENTS }, { signal });
	return openRequests(page.events).some((event) => event.type === "chat.input_requested");
}

async function send(target: CloudBotTarget, text: string, clientMessageId: string): Promise<Outcome> {
	const client = createRendererCloudCpClient(target.baseUrl);
	const signal = AbortSignal.timeout(SEND_DEADLINE_MS);
	try {
		if (await awaitsUser(client, target, signal)) return { status: "failed", reason: "awaiting_user" };
	} catch {
		return { status: "failed", reason: "not_delivered" };
	}
	try {
		const { event } = await client.sendSessionMessage(target.orgId, target.sessionId, { text: cloudMentionText(text), displayText: text },
			{ idempotencyKey: `${clientMessageId}:${target.projectId}`, signal });
		return { status: "working", sequence: event.sequence };
	} catch (error) {
		const refused = error instanceof CloudCpError && error.status >= 400 && error.status < 500 && error.status !== 408;
		return { status: "failed", reason: refused ? "not_delivered" : "unconfirmed" };
	}
}

async function record(mention: { sessionId: string; clientMessageId: string; projectId: string }, outcome: Outcome): Promise<void> {
	const { sessionId, clientMessageId, projectId } = mention;
	const { response } = await apiClient.POST("/api/v1/cloud-bot-mentions", { body: { sessionId, clientMessageId, projectId, ...outcome } });
	if (!response.ok) throw new AoError("CLOUD_MENTION_NOT_RECORDED", `Cloud mention outcome not recorded (${response.status})`);
}

export async function sendToCloudBots(queryClient: QueryClient, origin: string, targets: readonly CloudBotTarget[], text: string, clientMessageId: string): Promise<void> {
	await Promise.allSettled(targets.map(async (target) =>
		record({ sessionId: origin, clientMessageId, projectId: target.projectId }, await send(target, text, clientMessageId))));
	await queryClient.invalidateQueries({ queryKey: cloudBotMentionsQueryKey });
}

async function finalReply(client: EventsClient, mention: PendingMention, end: CloudCpClientEvent, after: number): Promise<string> {
	const { turnId, attempt } = payloadOf(end);
	const parts: { item: unknown; text: string }[] = [];
	const text = () => {
		const reply = withoutWakeTag(parts.reverse().map((part, index) => (index > 0 && part.item !== parts[index - 1]!.item ? "\n\n" : "") + part.text).join("")).trim();
		return isPlaceholderText(reply) ? "" : reply;
	};
	for (let before = end.sequence; ;) {
		const page = await client.listChatEvents(mention.cloudOrgId, mention.cloudSessionId, { after, before, limit: PAGE, types: REPLY_EVENTS });
		for (const event of [...page.events].reverse()) {
			const payload = payloadOf(event);
			if (payload.turnId !== turnId) continue;
			if (event.type === "chat.activity") {
				if (TOOL_KINDS.includes(String((payload.activity as { kind?: unknown } | undefined)?.kind))) return text();
			} else if (event.type !== "chat.assistant_delta" || payload.attempt !== attempt) return text();
			else if (!payload.stream || payload.stream === "stdout") parts.push({ item: payload.itemId, text: String(payload.text ?? "") });
		}
		const next = page.nextBefore ?? 0;
		if (!page.hasOlder || next <= after + 1 || next >= before) return text();
		before = next;
	}
}

export async function cloudMentionOutcome(client: EventsClient, mention: PendingMention): Promise<Outcome> {
	const events: CloudCpClientEvent[] = [];
	for (let after = mention.sequence - 1; ;) {
		const page = await client.listChatEvents(mention.cloudOrgId, mention.cloudSessionId, { after, limit: PAGE, types: ["chat.user_message", ...PROGRESS_EVENTS] });
		events.push(...page.events);
		if (!page.hasMore || page.nextAfter <= after) break;
		after = page.nextAfter;
	}
	let turnId = events[0]?.sequence === mention.sequence ? payloadOf(events[0]).turnId : undefined;
	if (!turnId) return { status: "failed" };
	let after = mention.sequence;
	for (const event of events) {
		const payload = payloadOf(event);
		if (event.type === "chat.turn_steered" && payload.queuedTurnId === turnId) {
			turnId = payload.turnId;
			after = event.sequence;
		} else if (payload.turnId === turnId && TURN_ENDS.includes(event.type) && payload.reason !== "steered") {
			if (event.type !== "chat.turn_completed") return { status: "failed" };
			return { status: "answered", text: await finalReply(client, mention, event, after) };
		}
	}
	return { status: openRequests(events).length > 0 ? "needs_input" : "working" };
}

export async function followCloudMentions(client: EventsClient): Promise<PendingMention[]> {
	const { data, response } = await apiClient.GET("/api/v1/cloud-bot-mentions");
	if (!data) throw new AoError("CLOUD_MENTIONS_NOT_READ", `Cloud mentions not read (${response.status})`);
	await Promise.allSettled(data.mentions.filter((mention) => mention.sequence > 0).map(async (mention) => {
		const outcome = await cloudMentionOutcome(client, mention).catch((error: unknown): Outcome => {
			if (error instanceof CloudCpError && error.status === 404) return { status: "failed" };
			throw error;
		});
		await record(mention, outcome);
	}));
	return data.mentions;
}
