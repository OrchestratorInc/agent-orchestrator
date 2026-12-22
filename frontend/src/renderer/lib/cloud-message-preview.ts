import { cloudPullRequestAutomation } from "../../../../packages/shared/chat/pull-request-automation";
import { isDaemonLead } from "../components/chat/background-turns";
import type { PreviewableMessage } from "./bot-message-preview";
import type { CloudCpClientEvent } from "./cloud-cp";

/** The events a Cloud chat's preview is read from. */
export const CLOUD_PREVIEW_EVENT_TYPES = ["chat.user_message", "chat.assistant_delta", "chat.activity", "chat.turn_interrupted", "chat.turn_steered"];
/** The events that say what started a turn, and whether it was taken back. */
export const CLOUD_PROMPT_EVENT_TYPES = ["chat.user_message", "chat.turn_interrupted"];

type Payload = Record<string, unknown>;
const str = (value: unknown) => (typeof value === "string" ? value : "");
const payloadOf = (event: CloudCpClientEvent) => event.payload as Payload;

/** Whether AO opened the turn with this message: the chat's own rule, over the message as the chat reads it. */
function opensWake(event: CloudCpClientEvent): boolean {
	const payload = payloadOf(event);
	if (payload.origin !== "automation") return false;
	const pullRequestEvent = cloudPullRequestAutomation(payload.automation);
	return isDaemonLead({
		kind: "message", id: `cloud-event-${event.sequence}`, sequence: event.sequence, revision: 1,
		turnId: str(payload.turnId), role: "user", origin: "automation",
		text: typeof payload.displayText === "string" ? payload.displayText : str(payload.text),
		...(str(payload.senderSessionId) ? { senderSessionId: str(payload.senderSessionId) } : {}),
		...(str(payload.senderLabel) ? { senderLabel: str(payload.senderLabel) } : {}),
		...(str(payload.clientMessageId) ? { clientMessageId: str(payload.clientMessageId) } : {}),
		...(pullRequestEvent ? { pullRequestEvent } : {}),
		...(payload.continuation === true ? { continuation: true } : {}),
		streaming: false, delivery: "accepted", createdAt: event.createdAt,
	});
}

/** Whether a reply's prompt is older than these events, so they cannot say who started its turn. */
export function missesPrompts(events: readonly CloudCpClientEvent[]): boolean {
	const prompted = new Set(events.filter((event) => event.type === "chat.user_message").map((event) => str(payloadOf(event).turnId)));
	return events.some((event) => event.type === "chat.assistant_delta" && !prompted.has(str(payloadOf(event).turnId)));
}

/**
 * A Cloud chat's newest messages in the shape a local one's preview reads. In
 * Orchestrator V2 (`hideWakes`) a turn the user did not start shows only what
 * it told them, so its other replies are left out, as are those of a turn whose
 * prompt is not among the events. A message its sender took back is left out
 * with its turn; one steered into a running turn was still sent.
 */
export function cloudPreviewMessages(events: readonly CloudCpClientEvent[], hideWakes: boolean): PreviewableMessage[] {
	const messages: PreviewableMessage[] = [];
	const replies = new Map<string, PreviewableMessage>();
	const lead = new Map<string, boolean>();
	const deleted = new Set<string>();
	const steered = new Set<string>();
	for (const event of events) {
		const payload = payloadOf(event);
		const turnId = str(payload.turnId);
		if (event.type === "chat.user_message" && !lead.has(turnId)) lead.set(turnId, opensWake(event));
		if (event.type === "chat.turn_interrupted" && payload.reason === "deleted" && turnId) deleted.add(turnId);
		if (event.type === "chat.turn_steered" && payload.origin !== "automation" && turnId) steered.add(turnId);
	}
	for (const event of events) {
		const payload = payloadOf(event);
		const turnId = str(payload.turnId);
		if (deleted.has(turnId)) continue;
		const at = { createdAt: event.createdAt, sequence: event.sequence };
		if (event.type === "chat.user_message") {
			const origin = payload.origin === "automation" ? "automation" : "human";
			messages.push({ role: "user", origin, text: str(payload.displayText) || str(payload.text), turnId, ...at });
		} else if (event.type === "chat.turn_steered") {
			for (const key of replies.keys()) if (key.startsWith(`${turnId}:`)) replies.delete(key);
		} else if (event.type === "chat.activity") {
			const detail = ((payload.activity as Record<string, unknown> | undefined)?.detail ?? {}) as Record<string, unknown>;
			const told = detail.event === "orchestrator_message" ? detail.orchestratorMessage as Record<string, unknown> | undefined : undefined;
			const lines = told?.kind === "digest" && Array.isArray(told.items) ? told.items.map(str).filter(Boolean).join("\n\n") : "";
			if (told) messages.push({ role: "assistant", origin: "provider", text: lines || str(told.text), ...at });
		} else if (event.type === "chat.assistant_delta" && !(hideWakes && lead.get(turnId) !== false && !steered.has(turnId))) {
			const key = `${turnId || event.sequence}:${str(payload.itemId)}`;
			const reply = replies.get(key);
			if (reply) {
				reply.text += str(payload.text);
				continue;
			}
			const started: PreviewableMessage = { role: "assistant", origin: "provider", text: str(payload.text), turnId, ...(steered.has(turnId) ? { inSteeredTurn: true } : {}), ...at };
			replies.set(key, started);
			messages.push(started);
		}
	}
	return messages;
}
