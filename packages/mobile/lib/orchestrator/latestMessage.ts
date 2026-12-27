// The newest thing said in an orchestrator's chat, the person's message, the
// orchestrator's or a question it waits on, for its row in the Projects list.
import { humanVisibleText, sharedFrom } from "../chat/automationMessages";
import { botReplyOf, replacedBotNotices } from "../chat/botMentions";
import { stagedAttachmentParts } from "../chat/messageAttachments";
import { reactionOf } from "../chat/messageReactions";
import { cardQuestions } from "../chat/orchestratorQuestion";
import { isUserWritten, orchestratorMessageOf, orchestratorV2Items } from "../chat/orchestratorChat";
import { isAutomationSteer } from "../chat/timelineModel";
import type { ConversationItem, ConversationSnapshot } from "../chat/types";

type ShownMessage = { text: string; at: string; attachmentsOnly?: boolean; reply?: boolean };

export type LatestMessage = Omit<ShownMessage, "reply"> & {
	/** When each reply read so far was said, for the unread count. */
	replies: readonly number[];
	/** Older history was left unread. */
	truncated: boolean;
};

/** What the daemon writes for a send that had attachments and no words. */
const GENERATED_ATTACHMENT_TEXT = /^(?:Attached \d+ item\(s\) for context|Use the attached \d+ (?:annotation|chat excerpt)\(s\) as context)$/;

function messageOf(item: ConversationItem, harness: string | undefined): ShownMessage | undefined {
	const at = item.createdAt;
	const bot = botReplyOf(item);
	// A bot still working, or one that did not answer, has said nothing.
	if (bot) return bot.status === "answered" || bot.status === "needs_input" ? { text: bot.text, at, reply: true } : undefined;
	const told = orchestratorMessageOf(item);
	if (told) return { text: (told.kind === "digest" && told.items[0]) || told.text, at, reply: true };
	const steer = item.kind === "activity" && item.activityKind === "system" && item.detail?.event === "steer" ? item.detail : undefined;
	if (item.kind !== "message" && !steer) {
		if (item.activityKind !== "user_input" || item.status !== "pending") return undefined;
		return { text: cardQuestions(item, harness, "show")?.[0]?.asked.title || item.detail?.message?.trim() || item.summary, at };
	}
	if (item.kind === "message" && item.role === "assistant") return item.text.trim() ? { text: item.text, at, reply: true } : undefined;
	const shared = sharedFrom(item);
	if (item.kind === "message" ? !isUserWritten(item) : !shared && isAutomationSteer(steer)) return undefined;
	const { body, attachments } = stagedAttachmentParts(shared?.body ?? humanVisibleText(item.kind === "message" ? item.text : steer?.text ?? item.summary));
	const attached = Boolean(attachments.length || (item.kind === "message" ? item.content?.length || item.files?.length : steer?.attachedFiles?.length));
	const text = attached && GENERATED_ATTACHMENT_TEXT.test(body.trim()) ? "" : body.trim();
	if (text) return { text, at };
	return attached ? { text: "", at, attachmentsOnly: true } : undefined;
}

/** When the newest reply in a chat was said. */
export function newestReplyAt(snapshot: ConversationSnapshot): string | undefined {
	return snapshot.items.findLast((item) => messageOf(item, snapshot.harness)?.reply)?.createdAt;
}

export function latestShownMessage(snapshot: ConversationSnapshot, v2: boolean, truncated = false): LatestMessage | undefined {
	const items = v2 ? orchestratorV2Items(snapshot.items, snapshot.turns) : snapshot.items;
	let newest: { sequence: number; message: ShownMessage } | undefined;
	const replies: number[] = [];
	const replaced = replacedBotNotices(snapshot.items);
	for (const item of items) {
		if (replaced.has(item.id) || reactionOf(item)) continue;
		const message = messageOf(item, snapshot.harness);
		if (message?.reply) replies.push(Date.parse(message.at) || 0);
		if (message && !(newest && item.sequence <= newest.sequence)) newest = { sequence: item.sequence, message };
	}
	if (!newest) return undefined;
	const { reply: _reply, ...message } = newest.message;
	return { ...message, replies, truncated };
}
