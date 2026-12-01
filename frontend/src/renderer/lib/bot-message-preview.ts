/**
 * The last-message preview of a bot's sidebar row: the newest message of its
 * home chat that the bot chat itself shows, which is the user's own messages
 * and the bot's replies. Anything else a session receives (automation,
 * daemon notes, and worker reports once they carry their own origin) is
 * skipped, so the preview never shows a line the chat hides.
 */

export type PreviewableMessage = {
	role: "user" | "assistant";
	origin: "human" | "automation" | "daemon" | "provider";
	text: string;
	createdAt: string;
	sequence: number;
};

export type BotMessagePreview = {
	text: string;
	at: string;
	fromUser: boolean;
};

function shownInBotChat(message: PreviewableMessage): boolean {
	if (message.role === "assistant") return true;
	return message.origin === "human";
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
