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

/** The user's newest message: the one that says "Read" and when, under its bubble. */
export function latestUserMessageId(items: readonly ConversationItem[]): string | undefined {
	for (let index = items.length - 1; index >= 0; index -= 1) {
		const item = items[index];
		if (item?.kind === "message" && item.role === "user") return item.id;
	}
	return undefined;
}
