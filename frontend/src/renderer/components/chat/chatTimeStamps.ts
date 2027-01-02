import { createContext } from "react";
import type { ConversationItem } from "../../types/conversation";
import { isPosted } from "../../lib/render-frame";
import { isOrchestratorGreetingNote } from "./orchestratorGreeting";

/**
 * A time the chat already shows above its first message, such as a new
 * orchestrator's greeting stamped with when it was made: the first message
 * counts as following it, so it is stamped only after a quiet spell.
 */
export const TimelineStartTime = createContext<string | undefined>(undefined);

/** How long a chat stays quiet before the next message opens a new group under its time. */
const QUIET_SPELL_MS = 10 * 60_000;

/** What a bubbles chat draws as a message: the person's words, the bot's replies, its tells and what it posts. */
export function drawnAsMessage(item: ConversationItem): boolean {
	if (item.kind === "message") {
		// The hidden note that asks a new orchestrator to greet is not a message on screen.
		if (isOrchestratorGreetingNote(item)) return false;
		// An automation or PR feedback prompt, or a continue after a stop, draws no bubble of the person's.
		return item.role === "user" ? item.origin === "human" && !item.continuation : item.text.trim() !== "";
	}
	return isPosted(item) || item.kind === "activity" && item.detail?.event === "orchestrator_message" && Boolean(item.detail.orchestratorMessage);
}

function dayOf(at: number): number {
	const date = new Date(at);
	return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * The messages that get the time above them, as a phone's chat shows it: the
 * first one, the first of each day, and any that follows a quiet spell. Each
 * opens a new group of bubbles. `items` are the ones the chat draws, in order,
 * without relayed messages (relayedVia);
 * `since` is a time already shown above them (TimelineStartTime).
 */
export function timeStampedMessageIds(items: readonly ConversationItem[], since?: string): ReadonlySet<string> {
	const stamped = new Set<string>();
	const start = since ? Date.parse(since) : Number.NaN;
	let last: number | undefined = Number.isNaN(start) ? undefined : start;
	for (const item of items) {
		if (!drawnAsMessage(item)) continue;
		const at = Date.parse(item.createdAt);
		if (Number.isNaN(at)) continue;
		if (last === undefined || at - last >= QUIET_SPELL_MS || dayOf(at) !== dayOf(last)) stamped.add(item.id);
		last = at;
	}
	return stamped;
}
