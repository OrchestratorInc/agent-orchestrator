import { useCallback, useMemo, useRef } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import type { components } from "../../api/schema";
import { apiErrorCode } from "../lib/api-client";
import { CloudCpAuthError, CloudCpError } from "../lib/cloud-cp";
import type { CloudCpEnsureChatResult, CloudCpProject, CloudCpProjectRepository, CloudCpSession } from "../lib/cloud-cp/types";
import { cloudAgentOffered } from "../lib/cloud-agents";
import { ORCHESTRATOR_OBJECTIVES_FEATURE, resolveCloudOffering } from "../lib/cloud-offering";
import { selectCloudOrchestratorHarness } from "../lib/cloud-orchestrator";
import { sameRepository } from "../lib/cloud-project-repos";
import { clientForSessionHost } from "../lib/host-clients";
import { sendOrchestratorMode } from "../lib/orchestrator-mode-hosts";
import { keepTerminalDraft, moveTerminalDraft } from "../lib/kept-terminal-draft";
import { clearPromptText, unsentTerminalText } from "../lib/terminal-local-echo";
import { addProjectFolder, type RepoAddFailure, throwRepoFailures } from "../lib/repo-add";
import { useCloudCp } from "./useCloudCp";
import { useCloudGitHubAppRepositories } from "./useCloudGitHubAppRepositories";
import { useSwitchOpenedCloudProjectToV2 } from "./useCloudOrchestratorMode";
import { type Settings, settingsQueryKey } from "./useSettings";
import { CLOUD_PROJECT_KIND, type WorkspaceSummary } from "../types/workspace";
import { cloudProjectsQueryKey, cloudSessionsQueryKey, workspaceQueryKeyForHost } from "./useWorkspaceQuery";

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
export function useProjectRepos(projectId: string, target: OrchestratorTarget = {}, enabled = true) {
	const { client } = useCloudCp(Boolean(target.cloudOrgId));
	return useQuery({
		queryKey: projectReposQueryKey(projectId, target),
		queryFn: async (): Promise<ProjectRepo[]> => {
			if (target.cloudOrgId) {
				const { repositories } = await client.listProjectRepositories(target.cloudOrgId, projectId);
				return repositories.map(cloudProjectRepo);
			}
			return daemonProjectRepos(projectId, target.hostId);
		},
		enabled: enabled && Boolean(projectId),
	});
}

async function daemonProjectRepos(projectId: string, hostId?: string): Promise<ProjectRepo[]> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{id}/repos", { params: { path: { id: projectId } } });
	if (error) throw error;
	return data.repos ?? [];
}

export type RepoFolder = { path: string; name: string };

const NO_REPO_FOLDERS: RepoFolder[] = [];

function addedRepoFolders(results: readonly { data?: ProjectRepo[]; isPending: boolean }[]): RepoFolder[] {
	// All at once, so a row never moves or changes the default under the person.
	if (results.some((result) => result.isPending)) return NO_REPO_FOLDERS;
	return results.flatMap((result) => (result.data ?? []).flatMap((repo) => (repo.origin === "added" && repo.sourcePath ? [{ path: repo.sourcePath, name: repo.name }] : [])));
}

/** The folders a machine's V2-made orchestrators took as repos: their own project folder is Orchestrator's. */
export function useOrchestratorRepoFolders(workspaces: readonly WorkspaceSummary[], hostId?: string, exceptProjectId?: string): RepoFolder[] {
	const ids = useMemo(
		() => workspaces.filter((workspace) => workspace.rootManaged && workspace.hostId === hostId && workspace.kind !== CLOUD_PROJECT_KIND && workspace.id !== exceptProjectId).map((workspace) => workspace.id),
		[workspaces, hostId, exceptProjectId],
	);
	return useQueries({
		queries: ids.map((id) => ({ queryKey: projectReposQueryKey(id, { hostId }), queryFn: () => daemonProjectRepos(id, hostId) })),
		combine: addedRepoFolders,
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

const ARRIVAL_POLL_MS = 500;

/** Waits until the project's orchestrator has moved out of its terminal into this chat; asking joins the move under way. */
export function useOrchestratorArrival(projectId: string, sessionId: string, { hostId, cloudOrgId }: OrchestratorTarget): () => Promise<void> {
	const { client } = useCloudCp(Boolean(cloudOrgId));
	return useCallback(async () => {
		for (;;) {
			let answer: EnsureChatResult;
			if (cloudOrgId) answer = cloudEnsureChatResult(await client.ensureChatOrchestrator(cloudOrgId, projectId, {}));
			else {
				const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/projects/{id}/orchestrator/ensure-chat", { params: { path: { id: projectId } } });
				if (error) throw error;
				answer = data;
			}
			if (answer.state === "ready" && answer.session?.id === sessionId) return;
			if (answer.state !== "switching") throw new AoError("CHAT_CONTROLLER_NOT_READY", answer.reason || "The orchestrator could not move to Chat, so the message was not sent.");
			await new Promise((resolve) => setTimeout(resolve, ARRIVAL_POLL_MS));
		}
	}, [client, cloudOrgId, hostId, projectId, sessionId]);
}

const ENSURE_CHAT_POLL_MS = 2_000;
/** A daemon or Cloud answers with a failed switch for 5 seconds before an ask starts another; a Retry waits that out. */
const FAILED_SWITCH_HELD_MS = 5_250;
const ENSURE_CHAT_RETRIES = 6;
const ENSURE_CHAT_RETRY_MAX_MS = 16_000;

function ensureChatFailureIsTransient(error: unknown): boolean {
	if (!(error instanceof CloudCpError) || error instanceof CloudCpAuthError) return false;
	return error.status === 0 || error.status === 404 || error.status === 408 || error.status === 409 || error.status === 425 || error.status === 429 || error.status >= 500;
}

function throwCloudCpError(error: unknown): never {
	throw error instanceof CloudCpError ? error : new CloudCpError(error instanceof Error ? error.message : String(error), { status: 0, cause: error });
}

/** A control plane that has no provider list, or refuses it, starts on the project's own agent; any other failure is asked again. */
function noProviderList(error: unknown): [] {
	if (error instanceof CloudCpError && (error.status === 404 || error.status === 501 || !ensureChatFailureIsTransient(error))) return [];
	return throwCloudCpError(error);
}

function ensureChatRetryDelay(attempt: number, error: unknown): number {
	const backoff = Math.min(1_000 * 2 ** attempt, ENSURE_CHAT_RETRY_MAX_MS);
	return error instanceof CloudCpError && error.retryAfterMs ? Math.max(backoff, error.retryAfterMs) : backoff;
}

/** Read from the host itself: this window's list may predate one another computer started. */
async function hostRunsOrchestrator(hostId: string, projectId: string, signal: AbortSignal): Promise<boolean> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions", { params: { query: { project: projectId, orchestratorOnly: true, active: true } }, signal });
	if (error) throw error;
	return (data.sessions ?? []).some((session) => session.provisionState !== "failed");
}

/**
 * Brings the project's orchestrator to Chat and keeps asking while a switch
 * runs or the orchestrator is busy. The daemon (or the control plane) does
 * the work; asking again joins a switch already under way. A cloud project
 * that names no orchestrator agent starts one on the agent cloud
 * orchestrators prefer. With switchToV2 the project, or the self-hosted
 * machine it is on, is put in V2 first: an orchestrator that starts in V1
 * never says hello. A machine where one already runs keeps its mode.
 */
export function useEnsureChatOrchestrator(projectId: string, target: OrchestratorTarget = {}, enabled = true, switchToV2 = false) {
	const queryClient = useQueryClient();
	const { client } = useCloudCp(Boolean(target.cloudOrgId));
	const switchProject = useSwitchOpenedCloudProjectToV2();
	// Once per opening: this query asks again every few seconds while it waits.
	const switched = useRef("");
	const switchFailed = useRef({ projectId, at: 0 });
	return useQuery({
		queryKey: ["ensure-chat", orchestratorTargetKey(target), projectId],
		queryFn: async (): Promise<EnsureChatResult> => {
			const held = switchFailed.current.projectId === projectId ? switchFailed.current.at + FAILED_SWITCH_HELD_MS - Date.now() : 0;
			if (held > 0) {
				await new Promise((resolve) => setTimeout(resolve, held));
				const shown = queryClient.getQueryData<EnsureChatResult>(["ensure-chat", orchestratorTargetKey(target), projectId]);
				// A Cloud project keeps its own mode, whatever this desktop runs.
				const cloudInV2 = Boolean(target.cloudOrgId) && queryClient.getQueriesData<CloudCpProject[]>({ queryKey: cloudProjectsQueryKey })
					.some(([, projects]) => projects?.some((project) => project.id === projectId && project.orchestratorMode === "v2"));
				if (shown && !cloudInV2 && queryClient.getQueryData<Settings>(settingsQueryKey)?.orchestratorMode === "v1") return shown;
			}
			if (target.cloudOrgId) {
				// Its creator opening it in V2 is the switch for everyone in it, made
				// before its orchestrator starts. A failed switch says so and leaves
				// the chat to open in the project's own mode.
				const opened = `${target.cloudOrgId}/${projectId}`;
				if (switchToV2 && switched.current !== opened) {
					switched.current = opened;
					await switchProject(target.cloudOrgId, projectId);
				}
				const drafted = queryClient.getQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey })
					.flatMap(([, sessions]) => sessions ?? [])
					.find((session) => session.projectId === projectId && session.kind === "orchestrator" && unsentTerminalText(session.id));
				if (drafted && !keepTerminalDraft(drafted, unsentTerminalText(drafted.id))) return { state: "waiting", reasonCode: "TERMINAL_DRAFT", session: { id: drafted.id } as EnsureChatResult["session"] };
				if (drafted) clearPromptText(drafted.id);
				// Only a fallback: the control plane starts the agent the project names
				// (config.orchestrator) when it names one.
				const connections = await client.listUserProviderConnections().then((answer) => answer.providerConnections, noProviderList);
				const preferred = selectCloudOrchestratorHarness(connections);
				const offered = preferred && (cloudAgentOffered(preferred, undefined) ||
					cloudAgentOffered(preferred, (await client.me().catch(throwCloudCpError)).chatHarnesses));
				const harness = offered ? preferred : undefined;
				const answer = await client.ensureChatOrchestrator(target.cloudOrgId, projectId, harness ? { harness } : {}).catch(throwCloudCpError);
				const result = cloudEnsureChatResult(answer);
				if (answer.state === "failed" && answer.transitionId) switchFailed.current = { projectId, at: Date.now() };
				if (result.state === "switching" && result.session) {
					const status = await client.getInterfaceTransition(target.cloudOrgId, result.session.id).catch(() => undefined);
					if (status?.transition) result.transition = { phase: status.transition.phase, policy: status.transition.policy } as EnsureChatResult["transition"];
				}
				if (result.state === "ready") {
					const sessionId = result.session?.id;
					const listed = queryClient.getQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey })
						.some(([, sessions]) => sessions?.some((session) => session.id === sessionId));
					const projects = queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
					if (sessionId && !listed) await Promise.allSettled([projects, queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey })]);
				}
				return result;
			}
			const opened = `${orchestratorTargetKey(target)}/${projectId}`;
			if (switchToV2 && target.hostId && switched.current !== opened) {
				const { hostId } = target;
				const stillWanted = async (signal: AbortSignal) =>
					!(await hostRunsOrchestrator(hostId, projectId, signal)) && queryClient.getQueryData<Settings>(settingsQueryKey)?.orchestratorMode !== "v1";
				if (await sendOrchestratorMode(hostId, "v2", stillWanted)) void queryClient.invalidateQueries({ queryKey: ["settings", target.hostId] });
				switched.current = opened;
			}
			const ensureChat = async (body?: components["schemas"]["EnsureChatOrchestratorInput"]) => {
				const answer = await clientForSessionHost(target.hostId).POST("/api/v1/projects/{id}/orchestrator/ensure-chat", { params: { path: { id: projectId } }, ...(body ? { body } : {}) });
				if (answer.error) throw answer.error;
				return answer.data;
			};
			let data = await ensureChat();
			const drafted = data.session;
			// The terminal closes only once its unsent text is in the message box.
			if (data.draft && drafted && keepTerminalDraft(drafted, data.draft, target.hostId)) {
				data = await ensureChat({ keptDraft: data.draft });
				if (data.session && data.session.id !== drafted.id) moveTerminalDraft(drafted, data.session, target.hostId);
			}
			if (data.state === "failed" && data.transition?.phase === "failed") switchFailed.current = { projectId, at: Date.now() };
			if (data.state === "ready") void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(target.hostId) });
			return data;
		},
		enabled: enabled && Boolean(projectId),
		retry: (failures, error) => Boolean(target.cloudOrgId) && failures < ENSURE_CHAT_RETRIES && ensureChatFailureIsTransient(error),
		retryDelay: ensureChatRetryDelay,
		refetchOnWindowFocus: false,
		refetchInterval: (query) => {
			const state = query.state.data?.state;
			return state === "switching" || state === "waiting" ? ENSURE_CHAT_POLL_MS : false;
		},
	});
}

/**
 * A new orchestrator's name, look token and, when one was picked or written, its objective. A picked ready objective
 * keeps its setup even when the user adds to its text.
 */
/** The agent a new orchestrator runs on, with the model (or launch mode) and effort it starts with; empty ones are the agent's own. */
export type OrchestratorAgentPick = { harness: string; model: string; mode: string; effort: string };
export type NewOrchestratorInput = { name: string; color: string; objective?: string; objectiveTemplate?: string; agent?: OrchestratorAgentPick };

/** A project config's orchestrator role for the picked agent, sending only what was set. */
export function orchestratorRoleConfig(agent: OrchestratorAgentPick, cloud = false) {
	const agentConfig = {
		...(agent.model ? { model: agent.model } : {}),
		...(agent.mode && !cloud ? { mode: agent.mode } : {}),
		...(agent.effort ? { effort: agent.effort } : {}),
	};
	return { agent: agent.harness, ...(Object.keys(agentConfig).length ? { agentConfig } : {}) };
}

/**
 * Creates a project for a new orchestrator: an Orchestrator-owned root with no
 * repos yet, and its identity already set up in the chosen look. Resolves to the
 * project's id. hostId makes it on that self-hosted machine.
 */
export function useCreateOrchestratorProject(hostId?: string) {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async ({ name, color, objective, objectiveTemplate, agent }: NewOrchestratorInput) => {
			const create = (template: { objectiveTemplate?: string }) => clientForSessionHost(hostId).POST("/api/v1/projects", {
				body: { path: "", name, repos: [], config: { identity: { name, color, setUp: true, ...(objective ? { objective, ...template } : {}) }, ...(agent ? { orchestrator: orchestratorRoleConfig(agent) } : {}) } },
			});
			let answer = await create(objectiveTemplate ? { objectiveTemplate } : {});
			// A host on an older version refuses the template field before making anything; it still takes the objective.
			if (objective && objectiveTemplate && apiErrorCode(answer.error) === "INVALID_JSON") answer = await create({});
			if (answer.error) throw answer.error;
			return answer.data.project.id;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) }),
	});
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
		mutationFn: async ({ name, color, objective, objectiveTemplate, agent }: NewOrchestratorInput) => {
			if (!orgId) throw new AoError("CLOUD_ORCHESTRATOR_SIGNED_OUT", "Sign in to Orchestrator Cloud first.");
			let template = {};
			if (objective && objectiveTemplate) {
				// An older control plane refuses the field. The cached offering, or a read already in flight, may be stale, so read it now.
				const me = await client.me();
				if (resolveCloudOffering(me, undefined, false, orgId)?.features.includes(ORCHESTRATOR_OBJECTIVES_FEATURE)) template = { objectiveTemplate };
			}
			const { project } = await client.createOrchestrator(orgId, { name, color, ...(objective ? { objective, ...template } : {}), ...(agent ? { config: { orchestrator: orchestratorRoleConfig(agent, true) } } : {}) });
			return project.id;
		},
		onSuccess: () => queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey }),
	});
}

/**
 * Adds the repos picked in the New orchestrator pop-up to the orchestrator it
 * just made: folders by path on the machine it runs on (this computer, or
 * hostId), or, in Cloud, repositories the
 * organization's GitHub App grants, by URL.
 */
export function useAddNewOrchestratorRepos(cloudOrgId: string | undefined, hostId?: string) {
	const queryClient = useQueryClient();
	const { client } = useCloudCp(Boolean(cloudOrgId));
	const granted = useCloudGitHubAppRepositories(cloudOrgId, Boolean(cloudOrgId));
	// What earlier tries added, folders by path with their repo name and repositories by URL. A retry takes out the
	// ones no longer picked, and never a repo something else added to the project meanwhile.
	const addedFolders = useRef(new Map<string, string>());
	const addedRepositories = useRef(new Set<string>());
	return async (projectId: string, cloud: boolean, paths: readonly string[]) => {
		// Every repo is tried, so one that fails leaves the others in; a retry adds only the rest.
		const failures: RepoAddFailure[] = [];
		if (!cloud) {
			const daemon = clientForSessionHost(hostId);
			const dropped = [...addedFolders.current].filter(([path]) => !paths.includes(path));
			if (dropped.length) {
				const { data, error } = await daemon.GET("/api/v1/projects/{id}/repos", { params: { path: { id: projectId } } });
				if (error) throw error;
				for (const [path, name] of dropped) {
					if (data.repos?.some((repo) => repo.name === name)) {
						const { error: removeError } = await daemon.DELETE("/api/v1/projects/{id}/repos/{name}", { params: { path: { id: projectId, name } } });
						if (removeError) throw removeError;
					}
					addedFolders.current.delete(path);
				}
			}
			for (const path of paths) {
				try {
					const { added, name } = await addProjectFolder(projectId, path, hostId);
					if (added && name) addedFolders.current.set(path, name);
				} catch (error) {
					failures.push({ repo: path, error });
				}
			}
			await queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
			throwRepoFailures(failures, paths.length);
			return;
		}
		if (!paths.length && !addedRepositories.current.size) return;
		if (!cloudOrgId) throw new AoError("CLOUD_ORCHESTRATOR_SIGNED_OUT", "Sign in to Orchestrator Cloud first.");
		// A folder uploaded a moment ago is not in the list this render holds, so read it again.
		const grants = (await granted.refetch()).data ?? [];
		let { repositories: attached } = await client.listProjectRepositories(cloudOrgId, projectId);
		for (const repo of attached) {
			const mine = [...addedRepositories.current].find((url) => sameRepository(repo.url, url));
			if (!mine || paths.some((url) => sameRepository(repo.url, url))) continue;
			({ repositories: attached } = await client.removeProjectRepository(cloudOrgId, projectId, repo.name));
			addedRepositories.current.delete(mine);
		}
		const missing: { url: string; id: string }[] = [];
		for (const url of paths) {
			const grant = grants.find((repo) => sameRepository(repo.htmlUrl, url));
			if (!grant) {
				failures.push({ repo: url, error: new AoError("CLOUD_REPO_NOT_GRANTED", `Orchestrator can't see ${url} on GitHub. Give the Orchestrator GitHub App access to it, then add it again.`) });
				continue;
			}
			const id = grant.githubRepositoryId;
			if (attached.some((repo) => repo.githubRepositoryId === id) || missing.some((repo) => repo.id === id)) continue;
			missing.push({ url, id });
		}
		const add = async ({ url, id }: { url: string; id: string }) => {
			try {
				await client.addProjectRepository(cloudOrgId, projectId, id);
				addedRepositories.current.add(url);
				return true;
			} catch (error) {
				failures.push({ repo: url, error });
				return false;
			}
		};
		// The first repository to join a project with none becomes its main one, so until then they go one at a time.
		let hasMain = attached.length > 0;
		while (!hasMain && missing.length) hasMain = await add(missing.shift()!);
		await Promise.all(missing.map(add));
		failures.sort((a, b) => paths.indexOf(a.repo) - paths.indexOf(b.repo));
		await queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey });
		throwRepoFailures(failures, paths.length);
	};
}
