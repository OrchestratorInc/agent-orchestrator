import { useEffect, useMemo } from "react";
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
 * when they left; a reply newer than that, written before they came back, is new.
 * It goes by when the reply was written, not when it loaded: a chat can open on
 * an older copy and catch up a moment later. Replies written while they watch
 * are not new: they saw those land.
 */
export function useFirstNewMessageId(enabled: boolean, sessionId: string, latestSequence: number | undefined, items: readonly ConversationItem[]): string | undefined {
	const visit = useMemo(() => ({ leftAt: enabled ? readThrough(sessionId) : undefined, cameBack: Date.now() }), [enabled, sessionId]);
	useEffect(() => {
		// An empty chat (still loading, or never used) has nothing to have read.
		if (!enabled || !latestSequence || document.hidden) return;
		try {
			window.localStorage.setItem(KEY + sessionId, String(latestSequence));
		} catch {
			// Without storage the line simply never shows.
		}
	}, [enabled, sessionId, latestSequence]);
	return useMemo(() => {
		const { leftAt, cameBack } = visit;
		if (leftAt === undefined) return undefined;
		return items.find((item) => item.kind === "message" && item.role !== "user" && item.sequence > leftAt && Date.parse(item.createdAt) < cameBack)?.id;
	}, [items, visit]);
}
