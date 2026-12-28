import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { clientForSessionHost } from "../lib/host-clients";
import type { ConversationActivity, ConversationSnapshot } from "../types/conversation";
import { toSnapshot } from "./useConversation";

const OPEN_QUESTION_REFETCH_MS = 10_000;
/** The daemon's smallest command-output cap: only the question is read, never tool output. */
const OPEN_QUESTION_OUTPUT_LIMIT = 64;

export type BotOpenQuestion = { activity: ConversationActivity; harness: string };

export const botOpenQuestionQueryKey = (sessionId: string, hostId?: string) => ["bots", "open-question", hostId ?? "local", sessionId] as const;

/** The question a chat waits on, as its own chat picks it: the oldest open one, including one older than the page. */
export function openQuestion(page: Pick<ConversationSnapshot, "items" | "openQuestions">): ConversationActivity | undefined {
	return [...(page.openQuestions ?? []), ...page.items].find(
		(item): item is ConversationActivity => item.kind === "activity" && item.activityKind === "user_input" && item.status === "pending",
	);
}

/**
 * The open question of an orchestrator's chat, read while its sidebar row shows
 * the question mark, so the row's hover card has it before it opens. Once the
 * mark goes the answer is dropped, so a later question never opens on an old one.
 */
export function useBotOpenQuestion(sessionId: string | undefined, hostId: string | undefined, enabled: boolean) {
	const queryClient = useQueryClient();
	const queryKey = botOpenQuestionQueryKey(sessionId ?? "", hostId);
	const active = Boolean(sessionId) && enabled;
	useEffect(() => {
		if (!active) queryClient.removeQueries({ queryKey: botOpenQuestionQueryKey(sessionId ?? "", hostId), exact: true });
	}, [active, hostId, queryClient, sessionId]);
	return useQuery({
		queryKey,
		queryFn: async ({ signal }): Promise<BotOpenQuestion | null> => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/conversation", {
				params: { path: { sessionId: sessionId as string }, query: { limit: 1, outputLimit: OPEN_QUESTION_OUTPUT_LIMIT } },
				signal,
			});
			if (error) throw error;
			const page = toSnapshot(data as Parameters<typeof toSnapshot>[0]);
			const activity = openQuestion(page);
			return activity ? { activity, harness: page.harness } : null;
		},
		enabled: active,
		refetchInterval: active ? OPEN_QUESTION_REFETCH_MS : false,
	});
}
