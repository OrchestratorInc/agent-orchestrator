import { isOrchestratorGreetingNote } from "../components/chat/orchestratorGreeting";
import type { PreviewableMessage } from "./bot-message-preview";
import type { CloudCpClientEvent } from "./cloud-cp";

/** The events a Cloud chat's preview is read from. */
export const CLOUD_PREVIEW_EVENT_TYPES = ["chat.user_message", "chat.assistant_delta", "chat.activity"];

/**
 * A Cloud chat's newest messages in the shape a local one's preview reads. In
 * Orchestrator V2 (`hideWakes`) a turn the user did not start shows only what
 * it told them, so its other replies are left out.
 */
export function cloudPreviewMessages(events: readonly CloudCpClientEvent[], hideWakes: boolean): PreviewableMessage[] {
	const messages: PreviewableMessage[] = [];
	const replies = new Map<string, PreviewableMessage>();
	const prompted = new Set<string>();
	const wakes = new Set<string>();
	const str = (value: unknown) => (typeof value === "string" ? value : "");
	for (const event of events) {
		const payload = event.payload as Record<string, unknown>;
		const turnId = str(payload.turnId);
		const at = { createdAt: event.createdAt, sequence: event.sequence };
		if (event.type === "chat.user_message") {
			const origin = payload.origin === "automation" ? "automation" : "human";
			if (!prompted.has(turnId)) {
				prompted.add(turnId);
				if (origin === "automation" && !isOrchestratorGreetingNote({ origin, clientMessageId: str(payload.clientMessageId) })) wakes.add(turnId);
			}
			messages.push({ role: "user", origin, text: str(payload.displayText) || str(payload.text), ...at });
		} else if (event.type === "chat.activity") {
			const detail = ((payload.activity as Record<string, unknown> | undefined)?.detail ?? {}) as Record<string, unknown>;
			const told = detail.event === "orchestrator_message" ? detail.orchestratorMessage as Record<string, unknown> | undefined : undefined;
			if (told) messages.push({ role: "assistant", origin: "provider", text: str(told.text), ...at });
		} else if (event.type === "chat.assistant_delta" && !(hideWakes && wakes.has(turnId))) {
			const key = `${turnId || event.sequence}:${str(payload.itemId)}`;
			const reply = replies.get(key);
			if (reply) {
				reply.text += str(payload.text);
				continue;
			}
			const started: PreviewableMessage = { role: "assistant", origin: "provider", text: str(payload.text), ...at };
			replies.set(key, started);
			messages.push(started);
		}
	}
	return messages;
}
