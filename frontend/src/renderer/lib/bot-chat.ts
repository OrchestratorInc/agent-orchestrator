import { withoutWakeTag } from "../../../../packages/shared/chat/wake-tags";
import { isOrchestratorV2Marker, isUserQueuePrompt, orchestratorModeMarker, type ConversationItem } from "../types/conversation";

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

/**
 * Which entries of a chat belong to the bot: those from a "moved to Orchestrator V2" line
 * (Orchestrator V2 on) up to the next "Switched back" line (off). Before the
 * first line, a chat that goes on to switch back was the bot's from its start,
 * and one that goes on to switch to the bot was the orchestrator's. A chat with
 * no line at all is `tailBot`: the bot's on a bot's page, the orchestrator's elsewhere.
 */
export function botEras<T>(entries: readonly T[], markerOf: (entry: T) => "v1" | "v2" | undefined, tailBot: boolean): boolean[] {
	const marks = entries.map(markerOf);
	const first = marks.find((mark) => mark !== undefined);
	let bot = first === undefined ? tailBot : first === "v1";
	return marks.map((mark) => {
		if (mark) bot = mark === "v2";
		return bot;
	});
}

const untagged = new WeakMap<ConversationItem, ConversationItem>();

/** A reply without the tag Orchestrator V2 has it open with. */
export function withoutTag(item: ConversationItem): ConversationItem {
	if (item.kind !== "message" || item.role !== "assistant") return item;
	const text = withoutWakeTag(item.text);
	if (text === item.text) return item;
	const shown = untagged.get(item) ?? { ...item, text };
	untagged.set(item, shown);
	return shown;
}

/**
 * A chat that has been a bot's: in the bot's stretches (see botEras) only what
 * isBotChatItemVisible keeps; everywhere else the chat as the orchestrator showed it,
 * less any tag: one still on the V2 prompt after a switch to V1 goes on tagging replies.
 */
export function botChatItems(items: ConversationItem[], tailBot = true): ConversationItem[] {
	const eras = botEras(items, orchestratorModeMarker, tailBot);
	return items.flatMap((item, index) => {
		// The context reset made by the move to the bot is folded into its line.
		const next = items[index + 1];
		if (next && isOrchestratorV2Marker(next) && item.kind === "activity" && item.detail?.event === "context.reset") return [];
		if (eras[index]) return isBotChatItemVisible(item) ? [item] : [];
		const shown = withoutTag(item);
		return shown !== item && shown.kind === "message" && !shown.text ? [] : [shown];
	});
}

/** botChatItems for the orchestrator's own chat (Orchestrator V2 off): what follows the last line is the orchestrator's. */
export function orchestratorChatItems(items: ConversationItem[]): ConversationItem[] {
	return botChatItems(items, false);
}

function moveIndex(items: ConversationItem[], movedAt: string): number {
	const moved = Date.parse(movedAt);
	return items.findIndex((item) => isOrchestratorV2Marker(item) && Date.parse(item.createdAt) >= moved);
}

/** What chatSinceMove leaves out; nothing while the point it moved at is not among the items. */
export function itemsBeforeMove(items: ConversationItem[], movedAt: string): ConversationItem[] {
	return items.slice(0, Math.max(0, moveIndex(items, movedAt)));
}

const CONTINUE_NOTE_PREFIX = "orchestrator-greeting:continue:";
const continued = new WeakMap<ConversationItem, ConversationItem>();

/**
 * A chat moved out of its terminal at movedAt starts where it switched to Orchestrator V2; what came before is behind
 * View V1 terminal. Undefined while that point is not among the items. The switch line stays only where the
 * orchestrator was stopped mid-task and picks it up here.
 */
export function chatSinceMove(items: ConversationItem[], movedAt: string): ConversationItem[] | undefined {
	const start = moveIndex(items, movedAt);
	const marker = items[start];
	if (marker?.kind !== "activity") return undefined;
	const since = items.slice(start + 1);
	if (!since.some((item) => item.kind === "message" && item.clientMessageId?.startsWith(CONTINUE_NOTE_PREFIX))) return since;
	const line = continued.get(marker) ?? { ...marker, detail: { ...marker.detail, continues: true } };
	continued.set(marker, line);
	return [line, ...since];
}
