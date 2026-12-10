import { type InfiniteData, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { conversationCanvasDraws, type PendingCanvasDraws, type PlacedCanvasFrame } from "../lib/canvas-pending-draws";
import type { ConversationSnapshot } from "../types/conversation";
import { conversationQueryKey } from "./useConversation";

function drawsIn(data: InfiniteData<ConversationSnapshot> | undefined, frames: readonly PlacedCanvasFrame[]): PendingCanvasDraws {
	return conversationCanvasDraws(data?.pages ?? [], frames);
}

/** The canvas writes the agent has in flight, read from the session's conversation. */
export function usePendingCanvasDraws(sessionId: string, hostId: string | undefined, frames: readonly PlacedCanvasFrame[]): PendingCanvasDraws {
	const queryClient = useQueryClient();
	const key = useMemo(() => conversationQueryKey(sessionId, hostId), [hostId, sessionId]);
	const data = useSyncExternalStore(
		useCallback((onChange) => queryClient.getQueryCache().subscribe(onChange), [queryClient]),
		() => queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key),
	);
	return useMemo(() => drawsIn(data, frames), [data, frames]);
}

/**
 * Whether the agent is drawing a new frame right now. The inspector shows the
 * Canvas tab from that moment, before the frame lands, and re-renders only when
 * the answer changes, not on every streamed chat update.
 */
export function useCanvasDrawing(sessionId: string | undefined, hostId: string | undefined, frames: readonly PlacedCanvasFrame[], enabled: boolean): boolean {
	const queryClient = useQueryClient();
	const key = useMemo(() => (sessionId ? conversationQueryKey(sessionId, hostId) : undefined), [hostId, sessionId]);
	const last = useRef<{ data: unknown; frames: readonly PlacedCanvasFrame[]; drawing: boolean } | undefined>(undefined);
	return useSyncExternalStore(
		useCallback((onChange) => queryClient.getQueryCache().subscribe(onChange), [queryClient]),
		() => {
			if (!enabled || !key) return false;
			const data = queryClient.getQueryData<InfiniteData<ConversationSnapshot>>(key);
			if (last.current && last.current.data === data && last.current.frames === frames) return last.current.drawing;
			const drawing = drawsIn(data, frames).pendingFrames.length > 0;
			last.current = { data, frames, drawing };
			return drawing;
		},
	);
}
