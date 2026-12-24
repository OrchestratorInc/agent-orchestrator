import { apiErrorException } from "../lib/api-error-exception";
import { queryOptions, useMutation, useQueries, useQuery, useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { useCallback } from "react";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import type { HostId } from "../lib/hosts";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { useConnectedHosts } from "./useHostConnection";

export type Automation = components["schemas"]["AutomationResponse"];
export type AutomationRun = components["schemas"]["AutomationRunResponse"];
export type CreateAutomationInput = components["schemas"]["CreateAutomationRequest"];
export type UpdateAutomationInput = components["schemas"]["UpdateAutomationRequest"];

export const automationsQueryKey = ["automations"] as const;

function listKey(hostId?: HostId): readonly unknown[] {
	return hostId ? ["host", hostId, ...automationsQueryKey] : automationsQueryKey;
}

/**
 * The daemon gives a Scratchpad automation no project. The app names it by the
 * Scratchpad's workspace id instead, so pickers and filters never hold an empty
 * value; this turns that id back into the daemon's.
 */
export function daemonProjectId(projectId: string): string {
	return projectId === STANDALONE_WORKSPACE_ID ? "" : projectId;
}

function fromDaemon(automation: Automation): Automation {
	return automation.projectId ? automation : { ...automation, projectId: STANDALONE_WORKSPACE_ID };
}

async function fetchAutomationPage(cursor?: string, hostId?: HostId) {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/automations", { params: { query: { limit: 100, cursor } } });
	if (error) throw apiErrorException(error);
	return data;
}

function automationsQuery(hostId?: HostId) {
	return queryOptions({
		queryKey: listKey(hostId),
		queryFn: async () => {
			const automations: Automation[] = [];
			let cursor: string | undefined;
			do {
				const page = await fetchAutomationPage(cursor, hostId);
				automations.push(...(page?.automations ?? []).map(fromDaemon));
				cursor = page?.nextCursor;
			} while (cursor);
			return automations;
		},
		refetchInterval: (query) =>
			query.state.data?.some(
				(a) => a.activeRun !== undefined || a.latestRun?.status === "pending" || a.latestRun?.status === "spawning" || a.latestRun?.status === "running",
			) ? 15_000 : 60_000,
	});
}

export function useAutomations() {
	return useQuery(automationsQuery());
}

export function useRemoteAutomations() {
	const hosts = useConnectedHosts();
	const combine = useCallback(
		(results: UseQueryResult<Automation[]>[]) => results.map((result, index) => ({ hostId: hosts[index]!, data: result.data, error: result.error, isLoading: result.isLoading })),
		[hosts],
	);
	return useQueries({ queries: hosts.map((hostId) => ({ ...automationsQuery(hostId), retry: 1 })), combine });
}

export function useCreateAutomation() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: async (body: CreateAutomationInput) => {
			const { data, error } = await apiClient.POST("/api/v1/automations", { body: { ...body, projectId: daemonProjectId(body.projectId) } });
			if (error) throw apiErrorException(error);
			if (!data) throw new Error("Automation response was empty");
			return fromDaemon(data.automation);
		},
		onSuccess: (automation) => client.setQueryData<Automation[]>(automationsQueryKey, (current = []) => [...current, automation]),
	});
}

export function useUpdateAutomation() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: async ({ id, hostId, body }: { id: string; hostId?: HostId; body: UpdateAutomationInput }) => {
			const { data, error } = await clientForSessionHost(hostId).PATCH("/api/v1/automations/{automationId}", { params: { path: { automationId: id } }, body });
			if (error) throw apiErrorException(error);
			if (!data) throw new Error("Automation response was empty");
			return fromDaemon(data.automation);
		},
		onMutate: async ({ id, hostId, body }) => {
			await client.cancelQueries({ queryKey: listKey(hostId), exact: true });
			const previous = client.getQueryData<Automation[]>(listKey(hostId));
			client.setQueryData<Automation[]>(listKey(hostId), (current = []) => current.map((item) => item.id === id ? { ...item, ...body } as Automation : item));
			return { previous };
		},
		onError: (_error, { hostId }, context) => client.setQueryData(listKey(hostId), context?.previous),
		onSuccess: (automation, { hostId }) => client.setQueryData<Automation[]>(listKey(hostId), (current = []) => current.map((item) => item.id === automation.id ? automation : item)),
	});
}

export function useDeleteAutomation() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: async ({ id, hostId }: { id: string; hostId?: HostId }) => {
			const { error } = await clientForSessionHost(hostId).DELETE("/api/v1/automations/{automationId}", { params: { path: { automationId: id } } });
			if (error) throw apiErrorException(error);
		},
		onSuccess: (_data, { id, hostId }) => client.setQueryData<Automation[]>(listKey(hostId), (current = []) => current.filter((item) => item.id !== id)),
	});
}

export function useRunAutomation() {
	const client = useQueryClient();
	return useMutation({
		mutationFn: async ({ id, hostId }: { id: string; hostId?: HostId }) => {
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/automations/{automationId}/run", { params: { path: { automationId: id } } });
			if (error) throw apiErrorException(error);
		},
		onSettled: (_data, _error, { hostId }) => client.invalidateQueries({ queryKey: listKey(hostId) }),
	});
}

export function useAutomationRuns(id: string | null, hostId?: HostId) {
	return useQuery({
		queryKey: [...listKey(hostId), id, "runs"],
		queryFn: async () => {
			if (!id) return [];
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/automations/{automationId}/runs", { params: { path: { automationId: id }, query: { limit: 100 } } });
			if (error) throw apiErrorException(error);
			return data?.runs ?? [];
		},
		enabled: Boolean(id),
		refetchInterval: (query) =>
			query.state.data?.some((r) => r.status === "pending" || r.status === "spawning" || r.status === "running") ? 15_000 : 60_000,
	});
}
