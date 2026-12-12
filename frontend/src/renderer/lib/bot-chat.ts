import { isOrchestratorV2Marker, isUserQueuePrompt, type ConversationItem } from "../types/conversation";

/**
 * What a bot's chat shows: the user's own messages and everything the bot
 * does (its replies, and activity such as approvals it waits on). Messages
 * delivered on the user's side that the user did not write are hidden:
 * worker reports, context updates when the bot's focus or repos change, and
 * messages other sessions send. The test is the durable message origin
 * (`human`, or `automation` the user authored), never the message text.
 */
export function isBotChatItemVisible(item: ConversationItem): boolean {
	if (item.kind !== "message" || item.role !== "user") return true;
	return isUserQueuePrompt(item);
}

/** A bot's chat: above the line where it became a bot, the V1 chat as V1 showed it; below it, only what isBotChatItemVisible keeps. */
export function botChatItems(items: ConversationItem[]): ConversationItem[] {
	const line = items.findLastIndex(isOrchestratorV2Marker);
	const before = items[line - 1];
	const reset = before?.kind === "activity" && before.detail?.event === "context.reset" ? before : undefined;
	return items.filter((item, index) => item !== reset && (index < line || isBotChatItemVisible(item)));
}
