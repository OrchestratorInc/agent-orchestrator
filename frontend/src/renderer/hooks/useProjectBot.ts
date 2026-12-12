import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import { workspaceQueryKeyForHost } from "./useWorkspaceQuery";

export type OrchestratorIdentityView = components["schemas"]["OrchestratorIdentityView"];
export type ProjectRepo = components["schemas"]["WorkspaceRepo"];

/** An orchestrator's objective may be up to 16 KB, a limit shared with Cloud. */
export const ORCHESTRATOR_OBJECTIVE_MAX_LENGTH = 16 * 1024;
export type EnsureChatResult = components["schemas"]["EnsureChatOrchestratorResult"];

export const projectReposQueryKey = (projectId: string, hostId?: string) => ["project-repos", hostId ?? "local", projectId] as const;

/** A project's repos as V2 lists them. */
export function useProjectRepos(projectId: string, hostId?: string) {
	return useQuery({
		queryKey: projectReposQueryKey(projectId, hostId),
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{id}/repos", { params: { path: { id: projectId } } });
			if (error) throw error;
			return data.repos ?? [];
		},
		enabled: Boolean(projectId),
	});
}

function useProjectWrite<TInput>(hostId: string | undefined, projectId: string, write: (input: TInput) => Promise<unknown>) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: write,
		onSuccess: () => Promise.all([
			queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) }),
			queryClient.invalidateQueries({ queryKey: projectReposQueryKey(projectId, hostId) }),
		]),
	});
}

/** Edits the orchestrator's identity: any of name, color, objective and set-up state. */
export function useSetOrchestratorIdentity(projectId: string, hostId?: string) {
	return useProjectWrite(hostId, projectId, async (body: components["schemas"]["SetOrchestratorIdentityInput"]) => {
		const { data, error } = await clientForSessionHost(hostId).PATCH("/api/v1/projects/{id}/identity", { params: { path: { id: projectId } }, body });
		if (error) throw error;
		return data;
	});
}

/** Adds a repo from anywhere on that host's disk. */
export function useAddProjectRepo(projectId: string, hostId?: string) {
	return useProjectWrite(hostId, projectId, async (path: string) => {
		const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/projects/{id}/repos", { params: { path: { id: projectId } }, body: { path } });
		if (error) throw error;
		return data;
	});
}

/** Removes a repo that was added; live sessions keep their checkout. */
export function useRemoveProjectRepo(projectId: string, hostId?: string) {
	return useProjectWrite(hostId, projectId, async (name: string) => {
		const { data, error } = await clientForSessionHost(hostId).DELETE("/api/v1/projects/{id}/repos/{name}", { params: { path: { id: projectId, name } } });
		if (error) throw error;
		return data;
	});
}

const ENSURE_CHAT_POLL_MS = 2_000;

/**
 * Brings the project's orchestrator to Chat and keeps asking while a switch
 * runs or the orchestrator is busy. The daemon does the work; asking again
 * joins a switch already under way.
 */
export function useEnsureChatOrchestrator(projectId: string, hostId?: string, enabled = true) {
	const queryClient = useQueryClient();
	return useQuery({
		queryKey: ["ensure-chat", hostId ?? "local", projectId],
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/projects/{id}/orchestrator/ensure-chat", { params: { path: { id: projectId } } });
			if (error) throw error;
			if (data.state === "ready") void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
			return data;
		},
		enabled: enabled && Boolean(projectId),
		retry: false,
		refetchOnWindowFocus: false,
		refetchInterval: (query) => {
			const state = query.state.data?.state;
			return state === "switching" || state === "waiting" ? ENSURE_CHAT_POLL_MS : false;
		},
	});
}

/**
 * Creates a project for a new orchestrator: an Orchestrator-owned root with no
 * repos yet, and its bot already set up in the chosen look. Resolves to the
 * project's id.
 */
export function useCreateOrchestratorProject() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async ({ name, color }: { name: string; color: string }) => {
			const { data, error } = await apiClient.POST("/api/v1/projects", {
				body: { path: "", name, repos: [], config: { bot: { color, setUp: true } } },
			});
			if (error) throw error;
			return data.project.id;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(undefined) }),
	});
}
