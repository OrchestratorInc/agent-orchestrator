/**
 * The last-message preview of a bot's sidebar row: the newest message of its
 * home chat that the bot chat itself shows, which is the user's own messages
 * (origin `human`, or `automation` the user authored) and the bot's replies.
 * Anything else a session receives (worker reports, daemon notes, messages
 * other sessions send) is skipped, so the preview never shows a line the
 * chat hides. The rule matches `isBotChatItemVisible`.
 *
 * The text is the message as the chat displays it, reduced to one plain
 * line the way a messaging app previews a chat: no routing marker, no
 * Markdown, HTML or link targets, only its first sentence.
 */
import { isUsersPrompt, isUsersSteer, shownReplyText, withoutDigestMarker } from "../../../../packages/shared/chat/digest-reply";
import { daemonTurnIds, isOrchestratorMessage, shownWakeItems } from "../components/chat/background-turns";
import { stagedAttachmentParts } from "../components/chat/messageAttachments";
import { orchestratorMessageText, type ConversationItem, type ConversationSnapshot } from "../types/conversation";
import { findBlocks } from "./chat-find";

export type PreviewableMessage = {
	role: "user" | "assistant";
	origin: "human" | "automation" | "daemon" | "provider";
	authoredByUser?: boolean;
	text: string;
	turnId?: string;
	inSteeredTurn?: boolean;
	/** Attachments the user sent with the message; the daemon leaves its text parts out. */
	content?: readonly unknown[];
	createdAt: string;
	sequence: number;
};

export type BotMessagePreview = {
	text: string;
	at: string;
	fromUser: boolean;
	/** The message has attachments but no words to show; `text` is empty. */
	attachmentsOnly?: boolean;
	assistantMessageTimes?: readonly number[];
	truncated?: boolean;
};

/**
 * A local chat's messages as its chat draws them: a tell or digest reads as a
 * reply, and with `hideWakes` (an orchestrator in Orchestrator V2) a turn AO
 * opened keeps only those, as `shownWakeItems` does, so a reply the chat hides
 * is neither the preview nor unread.
 */
export function shownChatMessages(snapshot: Pick<ConversationSnapshot, "items" | "turns">, hideWakes: boolean): PreviewableMessage[] {
	const daemonTurns = hideWakes ? daemonTurnIds(snapshot.items) : new Set<string>();
	const wakes = new Map<string, ConversationItem[]>();
	for (const item of snapshot.items) {
		if (item.turnId && daemonTurns.has(item.turnId)) wakes.set(item.turnId, [...(wakes.get(item.turnId) ?? []), item]);
	}
	const shownInWakes = new Map<string, ConversationItem>();
	for (const [turnId, items] of wakes) {
		for (const item of shownWakeItems(items, snapshot.turns.find((turn) => turn.id === turnId), daemonTurns)) shownInWakes.set(item.id, item);
	}
	const messages: PreviewableMessage[] = [];
	for (const recorded of snapshot.items) {
		const item = recorded.turnId && wakes.has(recorded.turnId) ? shownInWakes.get(recorded.id) : recorded;
		if (!item) continue;
		if (item.kind === "message") messages.push(item);
		else if (isOrchestratorMessage(item) && item.detail?.orchestratorMessage) {
			messages.push({ role: "assistant", origin: "provider", text: orchestratorMessageText(item.detail.orchestratorMessage), createdAt: item.createdAt, sequence: item.sequence });
		}
	}
	return withSteeredTurns(messages, snapshot.items.filter((item) => item.kind === "activity"), snapshot.turns);
}

const isFromUser = (message: PreviewableMessage) =>
	message.role === "user" && (message.origin === "human" || (message.origin === "automation" && message.authoredByUser === true));

type PreviewableActivity = { turnId?: string; detail?: { event?: string; origin?: string; authoredByUser?: boolean; senderSessionId?: string; text?: string } };

export function withSteeredTurns(
	messages: readonly PreviewableMessage[],
	activities: readonly PreviewableActivity[],
	turns: readonly { id: string; hasHumanPrompt?: boolean }[] = [],
): PreviewableMessage[] {
	const steered = new Set([
		...activities.flatMap(({ turnId, detail }) => (turnId && detail?.event === "steer" && isUsersSteer(detail) ? [turnId] : [])),
		...turns.flatMap((turn) => (turn.hasHumanPrompt ? [turn.id] : [])),
	]);
	return messages.map((message) => (message.turnId && steered.has(message.turnId) ? { ...message, inSteeredTurn: true } : message));
}

function shownInBotChat(messages: readonly PreviewableMessage[]): PreviewableMessage[] {
	const yours = new Set(messages.filter((message) => message.role === "user" && isUsersPrompt(message)).map((message) => message.turnId));
	return messages.filter((message) => message.role === "assistant"
		? shownReplyText(message.text, { yours: message.inSteeredTurn === true || (message.turnId !== undefined && yours.has(message.turnId)) }) !== undefined
		: isFromUser(message));
}

/** One line of text: runs of whitespace (newlines included) become one space. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * The text the daemon stores for a send that had attachments and no words
 * (`chatUserMessage` in the conversations controller). Only read as such
 * when the message does carry attachments.
 */
const GENERATED_ATTACHMENT_TEXT = /^(?:Attached \d+ item\(s\) for context|Use the attached \d+ (?:annotation|chat excerpt)\(s\) as context)$/;

/** Enough of the source for a one-line preview; it bounds the parse and cleanup of a very long message. */
const PREVIEW_SOURCE_LIMIT = 2000;

// A URL ends before trailing punctuation, so "at https://x.dev/." keeps its full stop.
const URL_PATTERN = /\b[a-z][a-z\d+.-]*:\/\/[^\s<>"'()[\]]*[^\s<>"'()[\].,;:!?]/gi;
// A sentence ends at . ! ? or … (and any closing quote or bracket) before the next one's capital or digit.
const SENTENCE_END = /[.!?…]["'”’)\]]*(?=\s+["'“‘([]?[\p{Lu}\p{N}])/u;
const HAS_WORDS = /[\p{L}\p{N}]/u;

/** A web address reads as its host; any other address (ao://, file://) is dropped. */
function shortUrl(url: string): string {
	if (!/^https?:/i.test(url)) return "";
	try {
		return new URL(url).host.replace(/^www\./i, "");
	} catch {
		return "";
	}
}

/** One displayed block as plain words: no HTML, no addresses, one line. */
function plainBlock(block: string): string {
	return oneLine(
		block
			.replace(/<!--[\s\S]*?(?:-->|$)/g, " ")
			.replace(/<\/?[a-z][^>]*>/gi, " ")
			.replace(URL_PATTERN, shortUrl)
			.replace(/\(\s*\)/g, " "),
	).replace(/\s+([,.;:!?])/g, "$1");
}

function firstSentence(text: string): string {
	const end = SENTENCE_END.exec(text);
	return end ? text.slice(0, end.index + end[0].length) : text;
}

/**
 * A message's preview line: its displayed text (the chat's own Markdown
 * reading, so a link shows its label and images, emphasis and list marks are
 * gone) without the digest marker, HTML or addresses, cut to the first
 * sentence. A lead-in ending in ":" runs on into what follows it.
 */
export function messagePreviewText(text: string): string {
	const blocks: string[] = [];
	for (const block of findBlocks(withoutDigestMarker(text).slice(0, PREVIEW_SOURCE_LIMIT), true)) {
		const plain = plainBlock(block);
		if (!HAS_WORDS.test(plain)) continue;
		blocks.push(plain);
		if (blocks.length === 2) break;
	}
	if (blocks.length === 0) return "";
	const first = firstSentence(blocks[0]);
	return first === blocks[0] && first.endsWith(":") && blocks.length > 1 ? firstSentence(`${first} ${blocks[1]}`) : first;
}

/** A message's own words: no attachment list AO appended, and nothing for the daemon's stand-in for a wordless send. */
function authoredText(message: PreviewableMessage): { text: string; attachments: boolean } {
	const { body, attachments } = stagedAttachmentParts(message.text);
	const hasContent = Boolean(message.content?.length);
	const text = hasContent && GENERATED_ATTACHMENT_TEXT.test(body.trim()) ? "" : body;
	return { text, attachments: hasContent || attachments.length > 0 };
}

export function latestBotMessagePreview(messages: readonly PreviewableMessage[]): BotMessagePreview | undefined {
	let latest: PreviewableMessage | undefined;
	for (const message of shownInBotChat(messages)) {
		if ((oneLine(message.text) === "" && !message.content?.length)) continue;
		if (!latest || message.sequence > latest.sequence) latest = message;
	}
	if (!latest) return undefined;
	const authored = authoredText(latest);
	const text = messagePreviewText(authored.text);
	return {
		text,
		at: latest.createdAt,
		fromUser: latest.role === "user",
		...(text === "" && authored.attachments ? { attachmentsOnly: true } : {}),
	};
}

export function assistantMessageTimes(messages: readonly PreviewableMessage[]): number[] {
	const times: number[] = [];
	for (const message of shownInBotChat(messages)) {
		if (message.role !== "assistant" || oneLine(message.text) === "") continue;
		const at = Date.parse(message.createdAt);
		if (Number.isFinite(at)) times.push(at);
	}
	return times;
}

export function countUnreadAssistantMessages(
	preview: BotMessagePreview | null | undefined,
	readUntil: number,
	fallbackUnread: boolean,
): { count: number; capped: boolean } {
	if (preview?.assistantMessageTimes) {
		const count = preview.assistantMessageTimes.filter((at) => at > readUntil).length;
		const capped = Boolean(preview.truncated && count > 0 && count === preview.assistantMessageTimes.length);
		return { count, capped };
	}
	return { count: fallbackUnread ? 1 : 0, capped: false };
}
