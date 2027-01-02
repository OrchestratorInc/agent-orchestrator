import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { readChatAhead } from "../lib/bot-navigation";
import type { WorkspaceSession } from "../types/workspace";
import { conversationQueryKey, conversationQueryOptions, refreshLocalConversationOnce, refreshRemoteConversationOnce } from "./useConversation";

const REST_MS = 100;

/**
 * Reads an orchestrator's chat before its row opens it: at once on a press or focus,
 * or once the pointer rests on the row. Every move restarts the wait, so a sweep down
 * the list reads nothing.
 */
export function useReadOrchestratorChatAhead(orchestrator: WorkspaceSession | undefined, hostId: string | undefined, open: boolean) {
	const queryClient = useQueryClient();
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	useEffect(() => () => clearTimeout(timer.current), []);
	const read = () => {
		clearTimeout(timer.current);
		if (!orchestrator || open) return;
		if (hostId) {
			if (orchestrator.mode !== "chat") return;
			if (queryClient.getQueryState(conversationQueryKey(orchestrator.id, hostId))?.data !== undefined) refreshRemoteConversationOnce(queryClient, orchestrator.id, hostId);
			else void queryClient.prefetchInfiniteQuery(conversationQueryOptions(orchestrator.id, hostId));
			return;
		}
		if (queryClient.getQueryState(conversationQueryKey(orchestrator.id))?.isInvalidated) refreshLocalConversationOnce(queryClient, orchestrator.id);
		else void readChatAhead(queryClient, orchestrator.id, orchestrator);
	};
	const readWhenResting = () => {
		clearTimeout(timer.current);
		timer.current = setTimeout(read, REST_MS);
	};
	const cancel = () => clearTimeout(timer.current);
	return { read, readWhenResting, cancel };
}
