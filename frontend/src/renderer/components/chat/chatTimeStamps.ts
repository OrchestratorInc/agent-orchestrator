import { createContext } from "react";
import type { ConversationItem } from "../../types/conversation";
import { isOrchestratorGreetingNote } from "./orchestratorGreeting";

/**
 * A time the chat already shows above its first message, such as a new
 * orchestrator's greeting stamped with when it was made: the first message
 * counts as following it, so it is stamped only after a quiet spell.
 */
export const TimelineStartTime = createContext<string | undefined>(undefined);

const QUIET = 5 * 60_000;

/**
 * The user's messages that get the time above them, as a phone's chat shows it:
 * the first one, and any sent after the chat had been quiet for a while.
 * `since` is a time already shown above them (TimelineStartTime).
 */
export function timeStampedMessageIds(items: readonly ConversationItem[], since?: string): ReadonlySet<string> {
	const stamped = new Set<string>();
	const start = since ? Date.parse(since) : Number.NaN;
	let last: number | undefined = Number.isNaN(start) ? undefined : start;
	for (const item of items) {
		// The hidden note that asks a new orchestrator to greet is not a message on screen.
		if (item.kind !== "message" || isOrchestratorGreetingNote(item)) continue;
		const at = Date.parse(item.createdAt);
		if (Number.isNaN(at)) continue;
		if (item.role === "user" && (last === undefined || at - last >= QUIET)) stamped.add(item.id);
		last = at;
	}
	return stamped;
}
