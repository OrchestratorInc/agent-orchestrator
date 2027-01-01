export const REACTION_PREFIX = "bot-reaction:";

/** What an orchestrator is told with a reaction: orchestratorv2.ReactionNote in the daemon, which adds it to local ones. */
export const REACTION_NOTE = "The emoji in this message is a reaction the user tapped on the quoted message, not something they typed. Do what it calls for, then write back only if they need to know or do something: it answered or decided something and they must know the outcome, something failed, its meaning is unclear and matters (such as a 👎 on a proposal), or the quoted message waits for their approval in words, which a reaction does not give, so tell them to type it. Otherwise, as for thanks, agreement or a joke, reply with only [silent]: no emoji, no thanks, no reason. This covers only the reaction: anything they typed that is still unanswered gets its answer as usual, without a tag, and work already under way goes on and ends as it would have.";

export const isReactionId = (id: string | undefined): boolean => Boolean(id?.startsWith(REACTION_PREFIX));

type SteerDetail = { event?: string; content?: unknown };

/** Whether a message that joined a running turn is only a reaction, which nobody waits on an answer to. */
export function isReactionSteer(detail: SteerDetail | undefined): boolean {
	return detail?.event === "steer" && Array.isArray(detail.content) &&
		detail.content.some((block: { annotationId?: string; excerpt?: { reference?: { id?: string } } }) => isReactionId(block?.annotationId ?? block?.excerpt?.reference?.id));
}

/** Whether a reply came after a reaction joined its turn. The agent can answer before the reaction is recorded, so one begun since it was sent counts too. */
export function followsReaction(reply: { sequence: number; createdAt: string }, reaction: { sequence: number; detail?: { sentAt?: string } }): boolean {
	return reply.sequence > reaction.sequence || Date.parse(reply.createdAt) >= Date.parse(reaction.detail?.sentAt ?? "");
}
