// Emoji reactions and replies to one message in an orchestrator's chat, in the
// form the desktop sends and reads (its BotMessageActions.tsx): a message that
// carries one excerpt, whose id says what it is. Pure, so it is unit-tested.
import { REACTION_PREFIX } from "../../../shared/chat/reaction";
import type { ActivityDetail, ChatExcerpt, ConversationContentSummary, ConversationItem } from "./types";

export const REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "😮", "🤔", "🔥"] as const;

const REPLY_PREFIX = "bot-reply:";
/** The most quoted text the daemon takes with one message. */
const MOST_BYTES = 24 * 1024;

/** One bubble of a message: `start` is where its text begins in the message's. */
export type MessageTarget = { conversationId: string; messageId: string; revision: number; role: "user" | "assistant"; turnId?: string; text: string; start: number };

export type Reaction = { id: string; emoji: string };

export function reactionKey(target: Pick<MessageTarget, "messageId" | "revision" | "start">): string {
	return JSON.stringify([target.messageId, target.revision, target.start]);
}

export function fitsReference(text: string): boolean {
	return Boolean(text.trim()) && (text.length * 3 <= MOST_BYTES || new TextEncoder().encode(text).length <= MOST_BYTES);
}

/** The excerpt a reaction or a reply to `target` carries; `unique` tells two apart. */
export function targetExcerpt(target: MessageTarget, kind: "reaction" | "reply", unique: string): ChatExcerpt {
	const { conversationId, messageId, revision, role, turnId, text, start } = target;
	return {
		id: (kind === "reaction" ? REACTION_PREFIX : `${REPLY_PREFIX}${role}:`) + unique,
		order: Date.now(),
		conversationId,
		messageId,
		revision,
		text,
		snapshot: {
			version: 1,
			referenceFormat: "numbered-v1",
			captureMode: "exact",
			rawText: text,
			...(turnId ? { sourceTurnId: turnId } : {}),
			...(start >= 0 ? { sourceRange: { start, end: start + text.length, offsetUnit: "utf-16" as const } } : {}),
		},
	};
}

export function isReplyId(id: string | undefined): boolean {
	return Boolean(id?.startsWith(REPLY_PREFIX));
}

/** A reply to the person's own message, rather than to the orchestrator's. */
export function isReplyToYourself(id: string | undefined): boolean {
	return Boolean(id?.startsWith(`${REPLY_PREFIX}user:`));
}

/** What a message steered into a running turn refers to, as a message sent between turns carries it. */
export function steeredReferences(detail: ActivityDetail): ConversationContentSummary[] {
	if (!Array.isArray(detail.content)) return [];
	return (detail.content as { excerpt?: { reference?: Partial<ChatExcerpt> } }[]).flatMap((block) => {
		const ref = block?.excerpt?.reference;
		return ref?.text ? [{ type: "excerpt", text: ref.text, annotationId: ref.id, snapshot: ref.snapshot, sourceMessageId: ref.messageId, sourceRevision: ref.revision }] : [];
	});
}

/** The one message a sent message answers, drawn as a reply rather than as quotes. */
export function replyOf(content: readonly ConversationContentSummary[] | undefined): ConversationContentSummary | undefined {
	const excerpts = content?.filter((block) => block.type === "excerpt") ?? [];
	return excerpts.length === 1 && isReplyId(excerpts[0]!.annotationId) && !excerpts[0]!.comment && excerpts[0]!.text ? excerpts[0] : undefined;
}

type SentReaction = Reaction & { key?: string };

/** What a message that only reacts says, or undefined for any other item. */
export function reactionOf(item: ConversationItem): SentReaction | undefined {
	if (item.kind === "activity") {
		if (item.detail?.event !== "steer" || !Array.isArray(item.detail.content)) return undefined;
		return reactionIn([...item.detail.content as ConversationContentSummary[], ...steeredReferences(item.detail)], item.detail.text ?? item.summary);
	}
	if (item.role !== "user") return undefined;
	return reactionIn(item.content, item.text);
}

function reactionIn(content: readonly ConversationContentSummary[] | undefined, text: string): SentReaction | undefined {
	const ref = content?.find((block) => block.type === "excerpt" && block.annotationId?.startsWith(REACTION_PREFIX));
	if (!ref?.annotationId) return undefined;
	const { annotationId: id, sourceMessageId: messageId, sourceRevision: revision = 0 } = ref;
	const start = ref.snapshot?.sourceRange?.start;
	const first = text.replace(/^Ultracode:\r?\n/, "").split("\n", 1)[0]!.trim();
	const emoji = REACTIONS.find((value) => value === first) ?? "";
	return { id, emoji, ...(emoji && messageId && start !== undefined ? { key: reactionKey({ messageId, revision, start }) } : {}) };
}

/** The newest reaction on each bubble. */
export function reactionsIn(items: readonly ConversationItem[]): Map<string, Reaction> {
	const reactions = new Map<string, Reaction>();
	for (const item of items) {
		const sent = reactionOf(item);
		if (sent?.key) reactions.set(sent.key, { id: sent.id, emoji: sent.emoji });
	}
	return reactions;
}

export function sameReactions(before: ReadonlyMap<string, Reaction>, after: ReadonlyMap<string, Reaction>): boolean {
	return before.size === after.size && [...after].every(([key, reaction]) => before.get(key)?.id === reaction.id);
}

/** A message on one line: what its Markdown says, without the marks. */
export function messagePreview(text: string): string {
	const plain = text
		.slice(0, 512)
		.replace(/^\s*(`{3,}|~{3,}).*$/gm, "")
		.replace(/^\s*\|?[\s:|-]*-[\s:|-]*\|?\s*$/gm, "")
		.replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/^\s*(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
		.replace(/(\*\*|__|~~|`)/g, "")
		.replace(/(^|\s)[*_](\S(?:.*?\S)?)[*_](?=\s|[.,;:!?)]|$)/g, "$1$2")
		.replace(/\s+/g, " ")
		.trim();
	return plain || text.slice(0, 512).replace(/\s+/g, " ").trim();
}
