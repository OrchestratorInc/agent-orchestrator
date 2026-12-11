import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { apiErrorException } from "../lib/api-error-exception";
import { apiClient } from "../lib/api-client";

export type Goal = components["schemas"]["GoalResponse"];
export type GoalStep = components["schemas"]["GoalStepResponse"];
export type GoalStepStatus = GoalStep["status"];
export type GoalStatus = Goal["status"];
export type CreateGoalInput = components["schemas"]["CreateGoalRequest"];
export type UpdateGoalInput = components["schemas"]["UpdateGoalRequest"];
export type GoalStepInput = components["schemas"]["GoalStepInput"];
export type UpdateGoalStepInput = components["schemas"]["UpdateGoalStepRequest"];
export type GoalAction = "start" | "pause" | "cancel" | "replan";

export const goalsQueryKey = ["goals"] as const;

const LIVE_POLL_MS = 5_000;
const IDLE_POLL_MS = 30_000;

/** Whether a goal can still change without anyone touching it. */
export function isGoalLive(goal: Pick<Goal, "status">): boolean {
	return goal.status === "planning" || goal.status === "running";
}

export function goalPollInterval(goals: readonly Pick<Goal, "status">[] | undefined): number {
	return goals?.some(isGoalLive) ? LIVE_POLL_MS : IDLE_POLL_MS;
}

export function useGoals() {
	return useQuery({
		queryKey: goalsQueryKey,
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/goals");
			if (error) throw apiErrorException(error);
			return data?.goals ?? [];
		},
		refetchInterval: (query) => goalPollInterval(query.state.data),
	});
}

function useGoalWrite<TVars>(write: (vars: TVars) => Promise<Goal>) {
	const client = useQueryClient();
	return useMutation({
		mutationFn: write,
		onSuccess: (goal) =>
			client.setQueryData<Goal[]>(goalsQueryKey, (current = []) =>
				current.some((item) => item.id === goal.id) ? current.map((item) => (item.id === goal.id ? goal : item)) : [goal, ...current],
			),
	});
}

function unwrap(result: { data?: { goal: Goal }; error?: unknown }): Goal {
	if (result.error) throw apiErrorException(result.error as Parameters<typeof apiErrorException>[0]);
	if (!result.data) throw new AoError("GOAL_RESPONSE_EMPTY", "The goal response was empty");
	return result.data.goal;
}

export function useCreateGoal() {
	return useGoalWrite(async (body: CreateGoalInput) => unwrap(await apiClient.POST("/api/v1/goals", { body })));
}

export function useUpdateGoal() {
	return useGoalWrite(async ({ id, body }: { id: string; body: UpdateGoalInput }) =>
		unwrap(await apiClient.PATCH("/api/v1/goals/{goalId}", { params: { path: { goalId: id } }, body })),
	);
}

export function useGoalAction() {
	return useGoalWrite(async ({ id, action }: { id: string; action: GoalAction }) => {
		const params = { params: { path: { goalId: id } } };
		switch (action) {
			case "start":
				return unwrap(await apiClient.POST("/api/v1/goals/{goalId}/start", params));
			case "pause":
				return unwrap(await apiClient.POST("/api/v1/goals/{goalId}/pause", params));
			case "cancel":
				return unwrap(await apiClient.POST("/api/v1/goals/{goalId}/cancel", params));
			case "replan":
				return unwrap(await apiClient.POST("/api/v1/goals/{goalId}/replan", params));
		}
	});
}

export function useDeleteGoal() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: async (id: string) => {
			const { error } = await apiClient.DELETE("/api/v1/goals/{goalId}", { params: { path: { goalId: id } } });
			if (error) throw apiErrorException(error);
			return id;
		},
		onSuccess: (id) => client.setQueryData<Goal[]>(goalsQueryKey, (current = []) => current.filter((item) => item.id !== id)),
	});
}

export function useAddGoalStep() {
	return useGoalWrite(async ({ id, body }: { id: string; body: GoalStepInput }) =>
		unwrap(await apiClient.POST("/api/v1/goals/{goalId}/steps", { params: { path: { goalId: id } }, body })),
	);
}

export function useUpdateGoalStep() {
	return useGoalWrite(async ({ id, stepId, body }: { id: string; stepId: string; body: UpdateGoalStepInput }) =>
		unwrap(await apiClient.PATCH("/api/v1/goals/{goalId}/steps/{stepId}", { params: { path: { goalId: id, stepId } }, body })),
	);
}

export function useRetryGoalStep() {
	return useGoalWrite(async ({ id, stepId }: { id: string; stepId: string }) =>
		unwrap(await apiClient.POST("/api/v1/goals/{goalId}/steps/{stepId}/retry", { params: { path: { goalId: id, stepId } } })),
	);
}

export function useDeleteGoalStep() {
	return useGoalWrite(async ({ id, stepId }: { id: string; stepId: string }) =>
		unwrap(await apiClient.DELETE("/api/v1/goals/{goalId}/steps/{stepId}", { params: { path: { goalId: id, stepId } } })),
	);
}

/** Steps that finished, counting skipped ones. */
export function goalFinishedCount(goal: Pick<Goal, "steps">): number {
	return goal.steps.filter((step) => step.status === "done" || step.status === "skipped").length;
}
