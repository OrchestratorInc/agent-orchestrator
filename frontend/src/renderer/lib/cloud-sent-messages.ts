import { useQuery, type QueryClient } from "@tanstack/react-query";
import { artifactMimeType } from "./artifact-attachment";
import type { CloudCpClientEvent } from "./cloud-cp";
import { CHAT_EVENTS_CACHE_MS, cloudChatEventsKey } from "./cloud-chat-history";
import type { CloudAttachment } from "./cloud-attachments";
import type { ComposerMention } from "./cloud-mentions";
import { CLOUD_ATTACHMENT_REFERENCE_PREFIX } from "./cloud-attachment-reference";

export interface CloudSentMessage {
	clientMessageId: string;
	kind: "message" | "steer";
	payload: Record<string, unknown>;
	createdAt: string;
	post?: { at: string; after: number };
	/** The newest event the chat held when it was sent; unset while its history was unread. */
	after?: number;
	sequence?: number;
	turnId?: string;
	steerInto?: string;
	wakes?: boolean;
	/** The start failure already known when it was sent. */
	startFailedAt?: string;
	/** Refused, or no answer came: not shown, but its event is still known if it arrives. */
	unanswered?: boolean;
}

export const LOCAL_TURN_PREFIX = "local:";

const sentKey = (orgId: string, sessionId: string) => ["cloud-sent-messages", orgId, sessionId] as const;
const NONE: CloudSentMessage[] = [];

export function recordCloudSend(queryClient: QueryClient, orgId: string, sessionId: string, sent: CloudSentMessage): void {
	queryClient.setQueryDefaults(["cloud-sent-messages"], { gcTime: CHAT_EVENTS_CACHE_MS, staleTime: Infinity });
	queryClient.setQueryData<CloudSentMessage[]>(sentKey(orgId, sessionId), (current = NONE) => {
		const earlier = current.find((entry) => entry.clientMessageId === sent.clientMessageId);
		if (!earlier) return [...current, sent];
		const next = { ...sent, createdAt: earlier.createdAt, ...(earlier.after !== undefined ? { after: earlier.after } : {}) };
		return earlier.unanswered
			? [...current.filter((entry) => entry !== earlier), next]
			: current.map((entry) => entry === earlier ? next : entry);
	});
}

/** With no change, drops the send. */
export function settleCloudSend(queryClient: QueryClient, orgId: string, sessionId: string, clientMessageId: string, change?: Partial<CloudSentMessage>): void {
	queryClient.setQueryData<CloudSentMessage[]>(sentKey(orgId, sessionId), (current) => {
		if (!current?.some((entry) => entry.clientMessageId === clientMessageId)) return current;
		return change
			? current.map((entry) => entry.clientMessageId === clientMessageId ? { ...entry, ...change } : entry)
			: current.filter((entry) => entry.clientMessageId !== clientMessageId);
	});
}

export function useCloudSends(orgId: string | undefined, sessionId: string): CloudSentMessage[] {
	return useQuery<CloudSentMessage[]>({
		queryKey: sentKey(orgId ?? "", sessionId),
		queryFn: () => NONE,
		enabled: false,
		staleTime: Infinity,
		gcTime: CHAT_EVENTS_CACHE_MS,
	}).data ?? NONE;
}

const acceptedKey = (orgId: string, sessionId: string) => [...sentKey(orgId, sessionId), "accepted"] as const;

export function cloudSendAttempt(queryClient: QueryClient, orgId: string, sessionId: string) {
	return {
		at: new Date().toISOString(),
		after: queryClient.getQueryData<CloudCpClientEvent[]>(cloudChatEventsKey(orgId, sessionId))?.at(-1)?.sequence ?? 0,
	};
}

export function recordAcceptedCloudTurn(queryClient: QueryClient, orgId: string, sessionId: string, attempt: ReturnType<typeof cloudSendAttempt>, message: { sequence: number; turnId?: unknown }) {
	const { turnId, sequence } = message;
	if (sequence > attempt.after && typeof turnId === "string" && turnId) {
		queryClient.setQueryData<ReadonlyMap<string, string>>(acceptedKey(orgId, sessionId), (current) =>
			current?.has(turnId) ? current : new Map(current).set(turnId, attempt.at));
	}
}

export async function trackCloudTurn<T extends { event: CloudCpClientEvent }>(queryClient: QueryClient, orgId: string, sessionId: string, request: Promise<T>): Promise<T> {
	const attempt = cloudSendAttempt(queryClient, orgId, sessionId);
	const result = await request;
	const event = result?.event;
	if (event?.type === "chat.user_message" && event.sessionId === sessionId) {
		recordAcceptedCloudTurn(queryClient, orgId, sessionId, attempt, { sequence: event.sequence, turnId: payloadOf(event).turnId });
	}
	return result;
}

export function useAcceptedCloudTurns(orgId: string | undefined, sessionId: string) {
	return useQuery<ReadonlyMap<string, string>>({
		queryKey: acceptedKey(orgId ?? "", sessionId),
		queryFn: () => new Map(),
		enabled: false,
		staleTime: Infinity,
		gcTime: CHAT_EVENTS_CACHE_MS,
	}).data;
}

function payloadOf(event: CloudCpClientEvent): Record<string, unknown> {
	return event.payload && typeof event.payload === "object" ? event.payload as Record<string, unknown> : {};
}

export interface CloudChatLog {
	events: CloudCpClientEvent[];
	/** By turn. */
	sentIds: ReadonlyMap<string, string>;
	/** The turns sent here to wake the session, each with the start failure already known then. */
	wakingTurnIds: ReadonlyMap<string, string | undefined>;
}

/** A person's chat.user_message does not carry the id it was sent under, so an unanswered send is matched by author, text and place. */
export function withCloudSends(events: CloudCpClientEvent[], sends: readonly CloudSentMessage[], viewerUserId: string | undefined): CloudChatLog {
	const sentIds = new Map<string, string>();
	const wakingTurnIds = new Map<string, string | undefined>();
	if (sends.length === 0) return { events, sentIds, wakingTurnIds };
	const own = new Map<string, CloudCpClientEvent>();
	const steers = new Set<unknown>();
	for (const event of events) {
		const payload = payloadOf(event);
		if (event.type === "chat.user_message" && typeof payload.turnId === "string" && viewerUserId && payload.authorUserId === viewerUserId) own.set(payload.turnId, event);
		if (event.type === "chat.turn_steer_requested" || event.type === "chat.turn_steered" || event.type === "chat.turn_steer_failed") {
			steers.add(payload.clientMessageId);
			steers.add(payload.queuedTurnId);
		}
	}
	const turnOf = new Map<CloudSentMessage, string>();
	for (const sent of sends) {
		if (sent.kind !== "message" || !sent.turnId) continue;
		turnOf.set(sent, sent.turnId);
		sentIds.set(sent.turnId, sent.clientMessageId);
	}
	for (const unanswered of [false, true]) {
		for (const sent of sends) {
			if (sent.kind !== "message" || sent.turnId || sent.after === undefined || Boolean(sent.unanswered) !== unanswered) continue;
			for (const [turnId, event] of own) {
				if (event.sequence <= sent.after || sentIds.has(turnId) || payloadOf(event).text !== sent.payload.text) continue;
				turnOf.set(sent, turnId);
				sentIds.set(turnId, sent.clientMessageId);
				break;
			}
		}
	}
	const newest = events.at(-1)?.sequence ?? 0;
	const local: CloudCpClientEvent[] = [];
	const append = (sent: CloudSentMessage, type: string, payload: Record<string, unknown>) =>
		local.push({ sessionId: events[0]?.sessionId ?? "", sequence: newest + (local.length + 1) / 1000, type, payload, createdAt: sent.createdAt });
	for (const sent of sends) {
		const read = sent.sequence !== undefined && newest >= sent.sequence;
		if (sent.kind === "steer") {
			if (!sent.unanswered && !read && !steers.has(sent.clientMessageId)) {
				append(sent, "chat.turn_steer_requested", { ...sent.payload, clientMessageId: sent.clientMessageId, authorUserId: viewerUserId });
			}
			continue;
		}
		const turnId = turnOf.get(sent) ?? `${LOCAL_TURN_PREFIX}${sent.clientMessageId}`;
		if (sent.wakes) wakingTurnIds.set(turnId, sent.startFailedAt);
		if (sent.unanswered) continue;
		if (!own.has(turnId) && !read) {
			sentIds.set(turnId, sent.clientMessageId);
			append(sent, "chat.user_message", { ...sent.payload, turnId, authorUserId: viewerUserId });
		}
		if (sent.steerInto && !steers.has(turnId)) {
			append(sent, "chat.turn_steer_requested", { ...sent.payload, turnId: sent.steerInto, queuedTurnId: turnId, clientMessageId: sent.clientMessageId });
		}
	}
	return { events: local.length > 0 ? [...events, ...local] : events, sentIds, wakingTurnIds };
}

export type CloudSteerOutcomes = ReadonlyMap<string, { state: "pending" | "steered" } | { state: "failed"; reason?: string }>;

export interface PreparedSend {
	text: string;
	files: { id: string; name: string; mimeType: string; bytes?: number; file?: Blob; data?: string; stagedPath?: string }[];
	mentions?: ComposerMention[];
	steer: boolean;
}

const uploaded = new Map<string, CloudAttachment>();

export function rememberCloudUpload(attachment: CloudAttachment): CloudAttachment {
	uploaded.set(attachment.id, attachment);
	return attachment;
}

export function sentCloudAttachments(message: string, attachmentIds: readonly string[]): CloudAttachment[] {
	return attachmentIds.map((id) => {
		const known = uploaded.get(id);
		if (known) return known;
		const at = message.lastIndexOf(`${CLOUD_ATTACHMENT_REFERENCE_PREFIX}${id}/`);
		const name = at < 0 ? "" : message.slice(at + CLOUD_ATTACHMENT_REFERENCE_PREFIX.length + id.length + 1).split(/\s/, 1)[0];
		let fileName = name;
		try {
			fileName = decodeURIComponent(name);
		} catch {
			fileName = name;
		}
		return { id, fileName, contentType: artifactMimeType(fileName) || "application/octet-stream", size: 0 };
	});
}
