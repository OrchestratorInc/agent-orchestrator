export type SlackSent = { to: string; text: string };

/** What an orchestrator sent in Slack, from a `slack_sent` record: `to` is a channel such as "#dev", or "me" for the user's own direct messages. */
export function slackSentOf(raw: unknown): SlackSent | undefined {
	const { to, text } = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	return typeof to === "string" && to && typeof text === "string" ? { to, text } : undefined;
}

/** Whether a message with this id was written to an orchestrator's bot in Slack. */
export const isSlackMessageId = (clientMessageId: unknown): clientMessageId is string =>
	typeof clientMessageId === "string" && clientMessageId.startsWith("slack-message:");
