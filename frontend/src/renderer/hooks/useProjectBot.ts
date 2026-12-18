import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { components } from "../../api/schema";
import { apiClient } from "../lib/api-client";
import type { CloudCpEnsureChatResult, CloudCpProjectRepository } from "../lib/cloud-cp/types";
import { selectCloudOrchestratorHarness } from "../lib/cloud-orchestrator";
import { clientForSessionHost } from "../lib/host-clients";
import { useCloudCp } from "./useCloudCp";
import { cloudProjectsQueryKey, workspaceQueryKeyForHost } from "./useWorkspaceQuery";

export type OrchestratorIdentityView = components["schemas"]["OrchestratorIdentityView"];
export type ProjectRepo = components["schemas"]["WorkspaceRepo"];

/** An orchestrator's objective may be up to 16 KB, a limit shared with Cloud. */
export const ORCHESTRATOR_OBJECTIVE_MAX_LENGTH = 16 * 1024;
export type EnsureChatResult = components["schemas"]["EnsureChatOrchestratorResult"];

/**
 * Where a project's orchestrator lives: this machine's daemon or a
 * self-hosted host's (hostId), or Orchestrator Cloud (cloudOrgId). The
 * orchestrator screens are the same for all three; only these hooks know the
 * difference.
 */
export type OrchestratorTarget = { hostId?: string; cloudOrgId?: string };

/** A stable key for the target, for query keys. */
export function orchestratorTargetKey(target: OrchestratorTarget): string {
	return target.cloudOrgId ? `cloud:${target.cloudOrgId}` : target.hostId ?? "local";
}

export const projectReposQueryKey = (projectId: string, target: OrchestratorTarget = {}) => ["project-repos", orchestratorTargetKey(target), projectId] as const;

/**
 * A cloud repository as the daemon lists a project's repos: its GitHub URL
 * stands where a local repo's folder does, so the screens' repo lists, which
 * key repos by path, take cloud and local repos alike.
 */
export function cloudProjectRepo(repo: CloudCpProjectRepository): ProjectRepo {
	return { name: repo.name, relativePath: repo.name, repo: repo.url, sourcePath: repo.url, origin: "added" };
}

/** A cloud ensure-chat answer in the daemon's shape; the screens read its state, reason and session id. */
export function cloudEnsureChatResult(result: CloudCpEnsureChatResult): EnsureChatResult {
	return {
		state: result.state,
		...(result.reason ? { reason: result.reason } : {}),
		...(result.reasonCode ? { reasonCode: result.reasonCode } : {}),
		...(result.session ? { session: { id: result.session.id } as EnsureChatResult["session"] } : {}),
	};
}

/** The queries a change to a project's orchestrator makes stale, on its target. */
function invalidateProject(queryClient: ReturnType<typeof useQueryClient>, projectId: string, target: OrchestratorTarget) {
	return Promise.all([
		target.cloudOrgId
			? queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey })
			: queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(target.hostId) }),
		queryClient.invalidateQueries({ queryKey: projectReposQueryKey(projectId, target) }),
	]);
}

/** A project's repos as V2 lists them. */
export function useProjectRepos(projectId: string, target: OrchestratorTarget = {}) {
	const { client } = useCloudCp(Boolean(target.cloudOrgId));
	return useQuery({
		queryKey: projectReposQueryKey(projectId, target),
		queryFn: async (): Promise<ProjectRepo[]> => {
			if (target.cloudOrgId) {
				const { repositories } = await client.listProjectRepositories(target.cloudOrgId, projectId);
				return repositories.map(cloudProjectRepo);
			}
			const { data, error } = await clientForSessionHost(target.hostId).GET("/api/v1/projects/{id}/repos", { params: { path: { id: projectId } } });
			if (error) throw error;
			return data.repos ?? [];
		},
		enabled: Boolean(projectId),
	});
}

function useProjectWrite<TInput>(target: OrchestratorTarget, projectId: string, write: (input: TInput) => Promise<unknown>) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: write,
		onSuccess: () => invalidateProject(queryClient, projectId, target),
	});
}

/** Edits the orchestrator's identity: any of name, color, objective and set-up state. */
export function useSetOrchestratorIdentity(projectId: string, target: OrchestratorTarget = {}) {
	const { client } = useCloudCp(Boolean(target.cloudOrgId));
	return useProjectWrite(target, projectId, async (body: components["schemas"]["SetOrchestratorIdentityInput"]) => {
		if (target.cloudOrgId) return client.setOrchestratorIdentity(target.cloudOrgId, projectId, body);
		const { data, error } = await clientForSessionHost(target.hostId).PATCH("/api/v1/projects/{id}/identity", { params: { path: { id: projectId } }, body });
		if (error) throw error;
		return data;
	});
}

/**
 * Adds a repo: a folder from anywhere on that host's disk, or, for a cloud
 * project, a repository the organization's GitHub App grants (its id).
 */
export function useAddProjectRepo(projectId: string, target: OrchestratorTarget = {}) {
	const { client } = useCloudCp(Boolean(target.cloudOrgId));
	return useProjectWrite(target, projectId, async (pathOrRepositoryId: string) => {
		if (target.cloudOrgId) return client.addProjectRepository(target.cloudOrgId, projectId, pathOrRepositoryId);
		const { data, error } = await clientForSessionHost(target.hostId).POST("/api/v1/projects/{id}/repos", { params: { path: { id: projectId } }, body: { path: pathOrRepositoryId } });
		if (error) throw error;
		return data;
	});
}

/** Removes a repo; live sessions keep their checkout. */
export function useRemoveProjectRepo(projectId: string, target: OrchestratorTarget = {}) {
	const { client } = useCloudCp(Boolean(target.cloudOrgId));
	return useProjectWrite(target, projectId, async (name: string) => {
		if (target.cloudOrgId) return client.removeProjectRepository(target.cloudOrgId, projectId, name);
		const { data, error } = await clientForSessionHost(target.hostId).DELETE("/api/v1/projects/{id}/repos/{name}", { params: { path: { id: projectId, name } } });
		if (error) throw error;
		return data;
	});
}

const ENSURE_CHAT_POLL_MS = 2_000;

/**
 * Brings the project's orchestrator to Chat and keeps asking while a switch
 * runs or the orchestrator is busy. The daemon (or the control plane) does
 * the work; asking again joins a switch already under way. A cloud project
 * that names no orchestrator agent starts one on the agent cloud
 * orchestrators prefer.
 */
export function useEnsureChatOrchestrator(projectId: string, target: OrchestratorTarget = {}, enabled = true) {
	const queryClient = useQueryClient();
	const { client } = useCloudCp(Boolean(target.cloudOrgId));
	return useQuery({
		queryKey: ["ensure-chat", orchestratorTargetKey(target), projectId],
		queryFn: async (): Promise<EnsureChatResult> => {
			if (target.cloudOrgId) {
				// Only a fallback: the control plane starts the agent the project names
				// (config.orchestrator) when it names one.
				const connections = await client.listUserProviderConnections().then((answer) => answer.providerConnections, () => []);
				const harness = selectCloudOrchestratorHarness(connections);
				const result = cloudEnsureChatResult(await client.ensureChatOrchestrator(target.cloudOrgId, projectId, harness ? { harness } : {}));
				if (result.state === "ready") void queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
				return result;
			}
			const { data, error } = await clientForSessionHost(target.hostId).POST("/api/v1/projects/{id}/orchestrator/ensure-chat", { params: { path: { id: projectId } } });
			if (error) throw error;
			if (data.state === "ready") void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(target.hostId) });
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
 * repos yet, and its identity already set up in the chosen look. Resolves to the
 * project's id.
 */
export function useCreateOrchestratorProject() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async ({ name, color }: { name: string; color: string }) => {
			const { data, error } = await apiClient.POST("/api/v1/projects", {
				body: { path: "", name, repos: [], config: { identity: { color, setUp: true } } },
			});
			if (error) throw error;
			return data.project.id;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(undefined) }),
	});
}

/**
 * Deletes an orchestrator the New orchestrator onboarding just made, when Back
 * leaves its repos page for the placement step. Unlike removing a project, it
 * says nothing: the user is only going back a step.
 */
export function useDiscardNewOrchestrator(projectId: string, target: OrchestratorTarget) {
	const queryClient = useQueryClient();
	const { client } = useCloudCp(Boolean(target.cloudOrgId));
	return async () => {
		if (target.cloudOrgId) {
			await client.deleteProject(target.cloudOrgId, projectId);
			await queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
			return;
		}
		const { error } = await clientForSessionHost(target.hostId).DELETE("/api/v1/projects/{id}", { params: { path: { id: projectId } } });
		if (error) throw error;
		await queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(target.hostId) });
	};
}

/**
 * Creates a cloud orchestrator in the organization: a project with no repo
 * yet, the caller's own, in the chosen look and name. Resolves to the
 * project's id.
 */
export function useCreateCloudOrchestrator(orgId: string | undefined) {
	const queryClient = useQueryClient();
	const { client } = useCloudCp(Boolean(orgId));
	return useMutation({
		mutationFn: async ({ name, color }: { name: string; color: string }) => {
			if (!orgId) throw new AoError("CLOUD_ORCHESTRATOR_SIGNED_OUT", "Sign in to Orchestrator Cloud first.");
			const { project } = await client.createOrchestrator(orgId, { name, color });
			return project.id;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey }),
	});
}
