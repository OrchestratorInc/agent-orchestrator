/**
 * The last-message preview of a bot's sidebar row: the newest message of its
 * home chat that the bot chat itself shows, which is the user's own messages
 * (origin `human`, or `automation` the user authored) and the bot's replies.
 * Anything else a session receives (worker reports, daemon notes, messages
 * other sessions send) is skipped, so the preview never shows a line the
 * chat hides. The rule matches `isBotChatItemVisible`.
 */

export type PreviewableMessage = {
	role: "user" | "assistant";
	origin: "human" | "automation" | "daemon" | "provider";
	authoredByUser?: boolean;
	text: string;
	createdAt: string;
	sequence: number;
};

export type BotMessagePreview = {
	text: string;
	at: string;
	fromUser: boolean;
	assistantMessageTimes?: readonly number[];
	truncated?: boolean;
};

function shownInBotChat(message: PreviewableMessage): boolean {
	if (message.role === "assistant") return true;
	return message.origin === "human" || (message.origin === "automation" && message.authoredByUser === true);
}

/** One line of text: runs of whitespace (newlines included) become one space. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

export function latestBotMessagePreview(messages: readonly PreviewableMessage[]): BotMessagePreview | undefined {
	let latest: PreviewableMessage | undefined;
	for (const message of messages) {
		if (!shownInBotChat(message) || oneLine(message.text) === "") continue;
		if (!latest || message.sequence > latest.sequence) latest = message;
	}
	if (!latest) return undefined;
	return { text: oneLine(latest.text), at: latest.createdAt, fromUser: latest.role === "user" };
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
