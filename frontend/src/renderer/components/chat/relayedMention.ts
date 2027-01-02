/** AO Cloud's copy of a message that mentioned this chat's orchestrator elsewhere has a client message id that starts with this. */
const RELAYED_MENTION_PREFIX = "orchestrator-mention:";

/**
 * Whether a message is that copy. It is nobody's own message here, yet someone
 * waits for its answer: it shows, under who sent it, and so does the reply.
 */
export function isRelayedMention(message: { clientMessageId?: string; origin?: string }): boolean {
	return message.origin === "automation" && Boolean(message.clientMessageId?.startsWith(RELAYED_MENTION_PREFIX));
}
