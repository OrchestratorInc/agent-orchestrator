// The newest message an orchestrator's chat shows, the person's or the
// orchestrator's, for its row in the Projects list (desktop: bot-message-preview).
import { humanVisibleText } from "../chat/automationMessages";
import { stagedAttachmentParts } from "../chat/messageAttachments";
import { isUserWritten, orchestratorMessageOf, orchestratorV2Items } from "../chat/orchestratorChat";
import type { ConversationItem, ConversationSnapshot } from "../chat/types";

export type LatestMessage = { text: string; at: string; attachmentsOnly?: boolean };

/** What the daemon writes for a send that had attachments and no words. */
const GENERATED_ATTACHMENT_TEXT = /^(?:Attached \d+ item\(s\) for context|Use the attached \d+ (?:annotation|chat excerpt)\(s\) as context)$/;

function messageOf(item: ConversationItem): LatestMessage | undefined {
	const at = item.createdAt;
	const told = orchestratorMessageOf(item);
	if (told) return { text: (told.kind === "digest" && told.items[0]) || told.text, at };
	if (item.kind !== "message") return undefined;
	if (item.role === "assistant") return item.text.trim() ? { text: item.text, at } : undefined;
	if (!isUserWritten(item)) return undefined;
	const { body, attachments } = stagedAttachmentParts(humanVisibleText(item.text));
	const attached = Boolean(item.content?.length || item.files?.length || attachments.length);
	const text = attached && GENERATED_ATTACHMENT_TEXT.test(body.trim()) ? "" : body.trim();
	if (text) return { text, at };
	return attached ? { text: "", at, attachmentsOnly: true } : undefined;
}

export function latestShownMessage(snapshot: ConversationSnapshot, v2: boolean): LatestMessage | undefined {
	const items = v2 ? orchestratorV2Items(snapshot.items, snapshot.turns) : snapshot.items;
	let newest: { sequence: number; message: LatestMessage } | undefined;
	for (const item of items) {
		if (newest && item.sequence <= newest.sequence) continue;
		const message = messageOf(item);
		if (message) newest = { sequence: item.sequence, message };
	}
	return newest?.message;
}
