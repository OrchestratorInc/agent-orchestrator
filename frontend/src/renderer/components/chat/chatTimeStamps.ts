import type { ConversationItem } from "../../types/conversation";

const QUIET = 5 * 60_000;

/**
 * The user's messages that get the time above them, as a phone's chat shows it:
 * the first one, and any sent after the chat had been quiet for a while.
 */
export function timeStampedMessageIds(items: readonly ConversationItem[]): ReadonlySet<string> {
	const stamped = new Set<string>();
	let last: number | undefined;
	for (const item of items) {
		if (item.kind !== "message") continue;
		const at = Date.parse(item.createdAt);
		if (Number.isNaN(at)) continue;
		if (item.role === "user" && (last === undefined || at - last >= QUIET)) stamped.add(item.id);
		last = at;
	}
	return stamped;
}
