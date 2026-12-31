import type { TurnState } from "../cloud/conversation-types";

/** How a turn that did not finish ended, in the desktop's words (its TURN_OUTCOME_COPY). */
export const TURN_OUTCOME_LABELS = {
	recovered: "This turn was recovered from an earlier session",
	interrupted: "The agent was interrupted by you",
	failed: "The agent ran into a problem",
} as const satisfies Partial<Record<TurnState, string>>;
