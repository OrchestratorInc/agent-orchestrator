/**
 * Goals: a goal the project's orchestrator plans into steps, each run by its
 * own worker. This computer's daemon keeps the goals of local projects; AO
 * Cloud keeps those of cloud projects when its offering lists the goals
 * feature. Both answer the same shapes, so the Goals view lists them together
 * and each write goes to wherever its goal lives.
 */

import { useMutation, useQuery, useQueryClient, type QueryKey } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { apiErrorException } from "../lib/api-error-exception";
import { apiClient } from "../lib/api-client";
import type { CloudCpClient, CloudCpGoal } from "../lib/cloud-cp";
import { GOALS_FEATURE } from "../lib/cloud-offering";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";

type LocalGoal = components["schemas"]["GoalResponse"];
export type GoalStep = components["schemas"]["GoalStepResponse"];
export type GoalStepStatus = GoalStep["status"];
export type GoalStatus = LocalGoal["status"];
export type GoalSource = "local" | "cloud";
/** A goal from either side, marked with where it lives. */
export type Goal = LocalGoal & { source: GoalSource };
export type CreateGoalInput = components["schemas"]["CreateGoalRequest"];
export type UpdateGoalInput = components["schemas"]["UpdateGoalRequest"];
export type GoalStepInput = components["schemas"]["GoalStepInput"];
export type UpdateGoalStepInput = components["schemas"]["UpdateGoalStepRequest"];
export type GoalAction = "start" | "pause" | "cancel" | "replan";

export const goalsQueryKey = ["goals"] as const;
export const cloudGoalsQueryKey = ["cloud-goals"] as const;

const LIVE_POLL_MS = 5_000;
const IDLE_POLL_MS = 30_000;
// The control plane reconciles goals on its own tick, so a live cloud goal is
// followed a little less closely than a local one.
const CLOUD_LIVE_POLL_MS = 10_000;
const CLOUD_IDLE_POLL_MS = 60_000;

/** Whether a goal can still change without anyone touching it. */
export function isGoalLive(goal: Pick<Goal, "status">): boolean {
	return goal.status === "planning" || goal.status === "running";
}

export function goalPollInterval(goals: readonly Pick<Goal, "status">[] | undefined, live = LIVE_POLL_MS, idle = IDLE_POLL_MS): number {
	return goals?.some(isGoalLive) ? live : idle;
}

/**
 * A cloud goal in the local shape. A cloud worker has no kanban column,
 * display status or structured report: the view shows its session status.
 */
export function fromCloudGoal(goal: CloudCpGoal): Goal {
	return {
		...goal,
		planRequest: goal.planRequest ?? 0,
		source: "cloud",
		steps: goal.steps.map((step) => ({
			...step,
			worker: step.worker ? { ...step.worker, displayStatus: "", kanbanColumn: "" } : undefined,
		})),
	};
}

function fromLocalGoal(goal: LocalGoal): Goal {
	return { ...goal, source: "local" };
}

/** Whether AO Cloud goals are offered, and the organization and query key they live under. */
export function useCloudGoalsScope() {
	const { client, baseUrl } = useCloudCp();
	const offering = useCloudOffering();
	const orgId = offering.org?.id ?? "";
	const available = offering.ready && orgId !== "" && offering.features.includes(GOALS_FEATURE);
	return { client, orgId, available, queryKey: [...cloudGoalsQueryKey, baseUrl, orgId] as const };
}

export function useGoals() {
	const local = useQuery({
		queryKey: goalsQueryKey,
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/goals");
			if (error) throw apiErrorException(error);
			return (data?.goals ?? []).map(fromLocalGoal);
		},
		refetchInterval: (query) => goalPollInterval(query.state.data),
	});
	const cloud = useCloudGoalsScope();
	const remote = useQuery({
		queryKey: cloud.queryKey,
		enabled: cloud.available,
		queryFn: async ({ signal }) => (await cloud.client.listGoals(cloud.orgId, undefined, { signal })).goals.map(fromCloudGoal),
		refetchInterval: (query) => goalPollInterval(query.state.data, CLOUD_LIVE_POLL_MS, CLOUD_IDLE_POLL_MS),
	});
	const goals = [...(local.data ?? []), ...(cloud.available ? (remote.data ?? []) : [])].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
	return {
		data: goals,
		// A side that fails only fails the list when there is nothing to show.
		isLoading: local.isLoading && (!cloud.available || remote.isLoading),
		error: goals.length === 0 ? (local.error ?? (cloud.available ? remote.error : null)) : null,
		refetch: () => Promise.all([local.refetch(), cloud.available ? remote.refetch() : Promise.resolve()]),
	};
}

type CloudScope = { client: CloudCpClient; orgId: string };

type WithoutNull<T> = { [K in keyof T]: Exclude<T[K], null> };

/** The daemon's optional fields may be null; AO Cloud's are absent instead. */
function withoutNull<T extends object>(value: T): WithoutNull<T> {
	return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== null)) as WithoutNull<T>;
}

/**
 * One write that goes to the goal's side: the daemon for a local goal, AO
 * Cloud for a cloud one. The answer replaces the goal in that side's list.
 */
function useGoalWrite<TVars extends { source: GoalSource }>(local: (vars: TVars) => Promise<LocalGoal>, cloud: (scope: CloudScope, vars: TVars) => Promise<CloudCpGoal>) {
	const client = useQueryClient();
	const scope = useCloudGoalsScope();
	return useMutation({
		mutationFn: async (vars: TVars): Promise<{ goal: Goal; key: QueryKey }> => {
			if (vars.source === "local") return { goal: fromLocalGoal(await local(vars)), key: goalsQueryKey };
			if (!scope.available) throw new AoError("GOALS_CLOUD_UNAVAILABLE", "AO Cloud goals are not available");
			const key = scope.queryKey;
			return { goal: fromCloudGoal(await cloud(scope, vars)), key };
		},
		onSuccess: async ({ goal, key }) => {
			await client.cancelQueries({ queryKey: key, exact: true });
			client.setQueryData<Goal[]>(key, (current = []) =>
				current.some((item) => item.id === goal.id) ? current.map((item) => (item.id === goal.id ? goal : item)) : [goal, ...current],
			);
		},
	});
}

function unwrap(result: { data?: { goal: LocalGoal }; error?: unknown }): LocalGoal {
	if (result.error) throw apiErrorException(result.error as Parameters<typeof apiErrorException>[0]);
	if (!result.data) throw new AoError("GOAL_RESPONSE_EMPTY", "The goal response was empty");
	return result.data.goal;
}

export function useCreateGoal() {
	return useGoalWrite(
		async ({ body }: { source: GoalSource; body: CreateGoalInput }) => unwrap(await apiClient.POST("/api/v1/goals", { body })),
		async ({ client, orgId }, { body }) =>
			(await client.createGoal(orgId, { ...withoutNull(body), steps: body.steps?.map((step) => withoutNull(step)) })).goal,
	);
}

export function useUpdateGoal() {
	return useGoalWrite(
		async ({ id, body }: { source: GoalSource; id: string; body: UpdateGoalInput }) =>
			unwrap(await apiClient.PATCH("/api/v1/goals/{goalId}", { params: { path: { goalId: id } }, body })),
		async ({ client, orgId }, { id, body }) => (await client.updateGoal(orgId, id, withoutNull(body))).goal,
	);
}

async function localGoalAction(id: string, action: GoalAction): Promise<LocalGoal> {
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
}

export function useGoalAction() {
	return useGoalWrite(
		({ id, action }: { source: GoalSource; id: string; action: GoalAction }) => localGoalAction(id, action),
		async ({ client, orgId }, { id, action }) => (await client.goalAction(orgId, id, action)).goal,
	);
}

export function useDeleteGoal() {
	const client = useQueryClient();
	const scope = useCloudGoalsScope();
	return useMutation({
		mutationFn: async ({ id, source }: { id: string; source: GoalSource }): Promise<{ id: string; key: QueryKey }> => {
			if (source === "cloud") {
				if (!scope.available) throw new AoError("GOALS_CLOUD_UNAVAILABLE", "AO Cloud goals are not available");
				const key = scope.queryKey;
				await scope.client.deleteGoal(scope.orgId, id);
				return { id, key };
			}
			const { error } = await apiClient.DELETE("/api/v1/goals/{goalId}", { params: { path: { goalId: id } } });
			if (error) throw apiErrorException(error);
			return { id, key: goalsQueryKey };
		},
		onSuccess: async ({ id, key }) => {
			await client.cancelQueries({ queryKey: key, exact: true });
			client.setQueryData<Goal[]>(key, (current = []) => current.filter((item) => item.id !== id));
		},
	});
}

export function useAddGoalStep() {
	return useGoalWrite(
		async ({ id, body }: { source: GoalSource; id: string; body: GoalStepInput }) =>
			unwrap(await apiClient.POST("/api/v1/goals/{goalId}/steps", { params: { path: { goalId: id } }, body })),
		async ({ client, orgId }, { id, body }) => (await client.addGoalStep(orgId, id, withoutNull(body))).goal,
	);
}

export function useUpdateGoalStep() {
	return useGoalWrite(
		async ({ id, stepId, body }: { source: GoalSource; id: string; stepId: string; body: UpdateGoalStepInput }) =>
			unwrap(await apiClient.PATCH("/api/v1/goals/{goalId}/steps/{stepId}", { params: { path: { goalId: id, stepId } }, body })),
		async ({ client, orgId }, { id, stepId, body }) => (await client.updateGoalStep(orgId, id, stepId, withoutNull(body))).goal,
	);
}

export function useRetryGoalStep() {
	return useGoalWrite(
		async ({ id, stepId }: { source: GoalSource; id: string; stepId: string }) =>
			unwrap(await apiClient.POST("/api/v1/goals/{goalId}/steps/{stepId}/retry", { params: { path: { goalId: id, stepId } } })),
		async ({ client, orgId }, { id, stepId }) => (await client.retryGoalStep(orgId, id, stepId)).goal,
	);
}

export function useDeleteGoalStep() {
	return useGoalWrite(
		async ({ id, stepId }: { source: GoalSource; id: string; stepId: string }) =>
			unwrap(await apiClient.DELETE("/api/v1/goals/{goalId}/steps/{stepId}", { params: { path: { goalId: id, stepId } } })),
		async ({ client, orgId }, { id, stepId }) => (await client.deleteGoalStep(orgId, id, stepId)).goal,
	);
}

/** Steps that finished, counting skipped ones. */
export function goalFinishedCount(goal: Pick<Goal, "steps">): number {
	return goal.steps.filter((step) => step.status === "done" || step.status === "skipped").length;
}
