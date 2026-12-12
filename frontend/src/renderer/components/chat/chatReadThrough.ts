import { useEffect, useMemo, useState } from "react";
import type { ConversationItem } from "../../types/conversation";

const KEY = "ao.chat.readThrough.";

function readThrough(sessionId: string): number | undefined {
	try {
		const value = Number(window.localStorage.getItem(KEY + sessionId));
		return Number.isFinite(value) && value > 0 ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * The first reply that arrived while the reader was away, for the "New messages"
 * line above it. A chat remembers (on this machine) how far its reader had read
 * when they left; what was already there on their return and is newer than that
 * is new. Replies that arrive while they watch are not: they saw those land.
 */
export function useFirstNewMessageId(enabled: boolean, sessionId: string, latestSequence: number | undefined, items: readonly ConversationItem[]): string | undefined {
	const leftAt = useMemo(() => (enabled ? readThrough(sessionId) : undefined), [enabled, sessionId]);
	// The newest item when this visit began.
	const [opened, setOpened] = useState<{ sessionId: string; sequence: number }>();
	useEffect(() => {
		// An empty chat (still loading, or never used) has nothing to have read.
		if (!enabled || !latestSequence) return;
		setOpened((current) => (current?.sessionId === sessionId ? current : { sessionId, sequence: latestSequence }));
		if (document.hidden) return;
		try {
			window.localStorage.setItem(KEY + sessionId, String(latestSequence));
		} catch {
			// Without storage the line simply never shows.
		}
	}, [enabled, sessionId, latestSequence]);
	return useMemo(() => {
		if (leftAt === undefined || opened?.sessionId !== sessionId) return undefined;
		const first = items.find((item) => item.kind === "message" && item.role !== "user" && item.sequence > leftAt && item.sequence <= opened.sequence);
		return first?.kind === "message" ? first.id : undefined;
	}, [items, leftAt, opened, sessionId]);
}
