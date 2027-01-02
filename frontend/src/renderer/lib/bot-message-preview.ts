/**
 * The last-message preview of a bot's sidebar row: the newest message of its
 * home chat that is the user's own or the bot's. Anything else a session
 * receives (worker reports, daemon notes, messages other sessions send from
 * any machine) is skipped. Which messages those are and what each one says
 * come from `chatMessageWords`, which reads them as the chat draws them; this
 * file only turns those words into one plain line, the way a messaging app
 * previews a chat: no Markdown, HTML or link targets, only its first sentence.
 */
import { withoutWakeTag } from "../../../../packages/shared/chat/wake-tags";
import { daemonTurnIds, hidesReply, isPlaceholderTell, replacedBotNotices, shownWakeItems, turnFacts } from "../components/chat/background-turns";
import { remarkUserSubset } from "../components/chat/ChatMarkdown";
import { hiddenTimelineTurnIds, orchestratorModeMarker, type ConversationItem, type ConversationSnapshot } from "../types/conversation";
import { botEras, withoutTag } from "./bot-chat";
import { findBlocks } from "./chat-find";
import type { BotRowWork } from "./bot-row-work";
import { chatMessageWords } from "./chat-message-words";
import { markSessionLinks, type SessionLinkTarget } from "./session-links";

export type SessionTitleOf = (target: SessionLinkTarget) => string | undefined;

export type PreviewableMessage = {
	role: "user" | "assistant";
	text: string;
	headline?: string;
	/** The user sent files, photos or quotes with it. */
	attachments?: boolean;
	createdAt: string;
	sequence: number;
};

export type BotMessagePreview = {
	text: string;
	at: string;
	fromUser: boolean;
	/** The message is only files, photos or a diagram; `text` is empty. */
	attachmentsOnly?: boolean;
	assistantMessageTimes?: readonly number[];
	truncated?: boolean;
	work?: BotRowWork;
};

/**
 * A local chat's messages as its chat draws them: a tell, digest or mentioned
 * bot's answer reads as a reply, and in Orchestrator V2 (its stretches of the
 * chat, or all of one with no switch line when `hideWakes`) a turn AO
 * opened keeps only those, and no turn keeps a reply marked for the digest, as
 * `shownWakeItems` does, so a reply the chat hides is neither the preview nor unread.
 */
export function shownChatMessages(snapshot: Pick<ConversationSnapshot, "items" | "turns">, hideWakes: boolean): PreviewableMessage[] {
	const daemonTurns = daemonTurnIds(snapshot, hideWakes);
	const eras = botEras(snapshot.items, orchestratorModeMarker, hideWakes);
	const wakes = new Map<string, ConversationItem[]>();
	for (const item of snapshot.items) {
		if (item.turnId && daemonTurns.has(item.turnId)) wakes.set(item.turnId, [...(wakes.get(item.turnId) ?? []), item]);
	}
	const shownInWakes = new Map<string, ConversationItem>();
	for (const [turnId, items] of wakes) {
		const ended = snapshot.turns.find((turn) => turn.id === turnId && turn.state !== "running" && turn.state !== "queued");
		for (const item of shownWakeItems(items, ended, daemonTurns)) shownInWakes.set(item.id, item);
	}
	const replaced = replacedBotNotices(snapshot.items);
	const hidden = hidesReply(snapshot.items, daemonTurns, turnFacts(snapshot.turns));
	// The chat's own hidden turns, less the queued ones: their messages wait above its chat box.
	const undrawn = hiddenTimelineTurnIds(snapshot);
	const dropped = new Set(snapshot.turns.flatMap((turn) => (turn.rolledBack || (turn.state !== "queued" && undrawn.has(turn.id)) ? [turn.id] : [])));
	const messages: PreviewableMessage[] = [];
	for (const [index, recorded] of snapshot.items.entries()) {
		if (replaced.has(recorded.id) || (recorded.turnId && dropped.has(recorded.turnId))) continue;
		const item = recorded.turnId && wakes.has(recorded.turnId) ? shownInWakes.get(recorded.id) : eras[index] ? recorded : withoutTag(recorded);
		if (!item || (eras[index] && (hidden(item) || isPlaceholderTell(item)))) continue;
		const words = chatMessageWords(item);
		if (words) messages.push({ ...words, createdAt: item.createdAt, sequence: item.sequence });
	}
	return messages;
}

/** One line of text: runs of whitespace (newlines included) become one space. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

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

/** One displayed block as plain words: no HTML (the chat keeps the user's own as typed), no addresses, one line. */
function plainBlock(block: string, typed: boolean): string {
	return oneLine(
		(typed ? block : block.replace(/<!--[\s\S]*?(?:-->|$)/g, " ").replace(/<\/?[a-z][^>]*>/gi, " "))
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
 * sentence. A lead-in ending in ":" runs on into what follows it. A bare
 * session link reads as the title `titleOf` gives it, a table as its first row.
 * `typed`: the user's own message, with the Markdown their bubble draws.
 */
export function messagePreviewText(text: string, titleOf: SessionTitleOf = () => undefined, typed = false): string {
	const blocks: string[] = [];
	let wordless = "";
	const marked = markSessionLinks(typed ? text : withoutWakeTag(text), titleOf);
	for (const block of findBlocks(marked.text.slice(0, PREVIEW_SOURCE_LIMIT), true, false, { plugins: typed ? [remarkUserSubset] : [], joinCells: true })) {
		const plain = marked.restore(plainBlock(block, typed));
		if (!HAS_WORDS.test(plain)) {
			wordless ||= plain;
			continue;
		}
		blocks.push(plain);
		if (blocks.length === 2) break;
	}
	if (blocks.length === 0) return wordless;
	const first = firstSentence(blocks[0]);
	return first === blocks[0] && first.endsWith(":") && blocks.length > 1 ? firstSentence(`${first} ${blocks[1]}`) : first;
}

export function latestBotMessagePreview(messages: readonly PreviewableMessage[], titleOf?: SessionTitleOf): BotMessagePreview | undefined {
	let latest: PreviewableMessage | undefined;
	for (const message of messages) {
		if (oneLine(message.text) === "" && !message.attachments) continue;
		if (!latest || message.sequence > latest.sequence) latest = message;
	}
	if (!latest) return undefined;
	const text = messagePreviewText(latest.headline ?? latest.text, titleOf, latest.role === "user");
	return {
		text,
		at: latest.createdAt,
		fromUser: latest.role === "user",
		...(text === "" ? { attachmentsOnly: true } : {}),
	};
}

export function assistantMessageTimes(messages: readonly PreviewableMessage[]): number[] {
	const times: number[] = [];
	for (const message of messages) {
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
