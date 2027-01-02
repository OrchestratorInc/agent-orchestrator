import { cloudConversationSnapshot } from "../../../../packages/shared/cloud/conversation";
import type { ConversationContentSummary, ConversationItem, ConversationTurn } from "../types/conversation";
import { shownChatMessages, type PreviewableMessage } from "./bot-message-preview";
import { steerContent } from "./cloud-attachments";
import type { CloudCpClientEvent } from "./cloud-cp";

/** The events a Cloud chat's preview is read from: its messages, and what says which of them the chat shows. */
export const CLOUD_PREVIEW_EVENT_TYPES = [
	"chat.user_message", "chat.user_message_edited", "chat.turn_steered", "chat.assistant_delta", "chat.activity",
	"chat.approval_requested", "chat.approval_decided", "chat.input_requested", "chat.input_resolved",
	"chat.turn_started", "chat.turn_completed", "chat.turn_interrupted", "chat.turn_aborted",
];
/** The events that say what started a turn, and whether it was taken back. */
export const CLOUD_PROMPT_EVENT_TYPES = ["chat.user_message", "chat.turn_interrupted"];

const turnOf = (event: CloudCpClientEvent) => {
	const { turnId } = event.payload as Record<string, unknown>;
	return typeof turnId === "string" ? turnId : "";
};

const promptedTurns = (events: readonly CloudCpClientEvent[]) =>
	new Set(events.filter((event) => event.type === "chat.user_message").map(turnOf));

/** Whether a reply's prompt is older than these events, so they cannot say who started its turn. */
export function missesPrompts(events: readonly CloudCpClientEvent[]): boolean {
	const prompted = promptedTurns(events);
	return events.some((event) => event.type === "chat.assistant_delta" && !prompted.has(turnOf(event)));
}

/**
 * A Cloud chat's newest messages, read from the same items its chat draws. In
 * Orchestrator V2 (`hideWakes`) a reply whose prompt is not among the events
 * may belong to a turn the chat hides, so it is left out.
 */
export function cloudPreviewMessages(events: readonly CloudCpClientEvent[], hideWakes: boolean): PreviewableMessage[] {
	return shownChatMessages(cloudPreviewPage(events, hideWakes), hideWakes);
}

/** The chat those messages are read from. */
export function cloudPreviewPage(events: readonly CloudCpClientEvent[], hideWakes: boolean): { items: ConversationItem[]; turns: ConversationTurn[] } {
	const snapshot = cloudConversationSnapshot({ id: "", orgId: "", harness: "", kind: "orchestrator" }, events, undefined, { partial: true });
	const prompted = promptedTurns(events);
	const items = (snapshot.items as unknown as ConversationItem[]).flatMap((item): ConversationItem[] => {
		if (hideWakes && item.kind === "message" && item.role === "assistant" && !prompted.has(item.turnId ?? "")) return [];
		if (item.kind !== "activity" || item.detail?.event !== "steer") return [item];
		return [{ ...item, detail: { ...item.detail, content: steerContent(item.detail.content as ConversationContentSummary[] | undefined) } }];
	});
	return { items, turns: snapshot.turns as unknown as ConversationTurn[] };
}
