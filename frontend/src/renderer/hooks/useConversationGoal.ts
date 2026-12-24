import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiErrorCode } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";

export type ConversationGoal = components["schemas"]["ControllersConversationGoal"];
type GoalResponse = components["schemas"]["ControllersConversationGoalResponse"];

/** While the agent works toward a goal its usage moves every few seconds. */
const ACTIVE_GOAL_POLL_MS = 3_000;
/** A paused, finished or absent goal changes only when someone acts on it. */
const IDLE_GOAL_POLL_MS = 30_000;
const GOAL_REQUEST_TIMEOUT_MS = 10_000;

export function conversationGoalQueryKey(sessionId: string, hostId?: string) {
	return hostId ? (["remote-conversation-goal", hostId, sessionId] as const) : (["conversation-goal", sessionId] as const);
}

/**
 * The chat's long-running goal, for agents that hold one (Codex). An agent
 * without goals answers `supported: false` once and is not asked again.
 */
export function useConversationGoal(sessionId: string | undefined, enabled: boolean, hostId?: string) {
	const queryClient = useQueryClient();
	const key = conversationGoalQueryKey(sessionId ?? "", hostId);
	const query = useQuery<GoalResponse>({
		queryKey: key,
		enabled: Boolean(sessionId) && enabled,
		retry: false,
		refetchInterval: (state) => {
			// The controller is starting or gone; the enabling gate brings it back.
			if (apiErrorCode(state.state.error) === "CHAT_CONTROLLER_NOT_READY") return false;
			const data = state.state.data;
			if (data && !data.supported) return false;
			return data?.goal?.status === "active" ? ACTIVE_GOAL_POLL_MS : IDLE_GOAL_POLL_MS;
		},
		queryFn: async ({ signal }) => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/conversation/goal", {
				params: { path: { sessionId: sessionId as string } },
				signal: AbortSignal.any([signal, AbortSignal.timeout(GOAL_REQUEST_TIMEOUT_MS)]),
			});
			// Thrown as the daemon sent it: the poll above reads its code.
			if (error) throw error;
			if (!data) throw apiErrorException(error);
			return data;
		},
	});
	const settle = (data: GoalResponse) => queryClient.setQueryData(key, data);
	const recheck = (error: unknown) => {
		if (apiErrorCode(error) === "CHAT_GOALS_UNSUPPORTED") void queryClient.invalidateQueries({ queryKey: key });
	};
	const path = { params: { path: { sessionId: sessionId as string } } };
	const start = useMutation({
		mutationFn: async (input: { objective: string; tokenBudget?: number }) => {
			const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/conversation/goal", {
				...path,
				body: { objective: input.objective, tokenBudget: input.tokenBudget },
			});
			if (error) throw error;
			if (!data) throw apiErrorException(error);
			return data;
		},
		onSuccess: settle,
		onError: recheck,
	});
	const setStatus = useMutation({
		mutationFn: async (status: "active" | "paused") => {
			const { data, error } = await clientForSessionHost(hostId).PATCH("/api/v1/sessions/{sessionId}/conversation/goal", {
				...path,
				body: { status },
			});
			if (error) throw error;
			if (!data) throw apiErrorException(error);
			return data;
		},
		onSuccess: settle,
		onError: recheck,
	});
	const clear = useMutation({
		mutationFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).DELETE("/api/v1/sessions/{sessionId}/conversation/goal", path);
			if (error) throw error;
			if (!data) throw apiErrorException(error);
			return data;
		},
		onSuccess: settle,
		onError: recheck,
	});
	return {
		supported: query.data?.supported === true,
		unsupported: query.data?.supported === false,
		goal: query.data?.goal,
		start,
		setStatus,
		clear,
		pending: start.isPending || setStatus.isPending || clear.isPending,
		error: start.error ?? setStatus.error ?? clear.error,
		reset: () => {
			start.reset();
			setStatus.reset();
			clear.reset();
		},
	};
}
