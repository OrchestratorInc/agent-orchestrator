export type SlackSent = { to: string; text: string };

/** What an orchestrator sent in Slack, from a `slack_sent` record: `to` is a channel such as "#dev", or "me" for the user's own direct messages. */
export function slackSentOf(raw: unknown): SlackSent | undefined {
	const { to, text } = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	return typeof to === "string" && to && typeof text === "string" ? { to, text } : undefined;
}

/** The record of a message the user asked for in Slack while the orchestrator was not there yet. */
export const SLACK_NEEDED_EVENT = "slack_needed";

/** Whether a message with this id was written to an orchestrator's bot in Slack. */
export const isSlackMessageId = (clientMessageId: unknown): clientMessageId is string =>
	typeof clientMessageId === "string" && clientMessageId.startsWith("slack-message:");

/** Where a message was written to an orchestrator's bot: a channel such as "#dev", "me" for a direct message, or "" for a channel whose name is not known. Undefined when it is not from Slack. */
export function slackPlaceOf({ clientMessageId, slackPlace }: { clientMessageId?: unknown; slackPlace?: unknown }): string | undefined {
	if (!isSlackMessageId(clientMessageId)) return undefined;
	if (typeof slackPlace === "string" && slackPlace) return slackPlace;
	return clientMessageId.split(":")[2]?.startsWith("D") ? "me" : "";
}
