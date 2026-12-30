import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useMemo, useState } from "react";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import type { components } from "../../../api/schema";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudGitHubAppRepositories } from "../../hooks/useCloudGitHubAppRepositories";
import { useNeedsYou, type NeedsYouItem } from "../../hooks/useNeedsYou";
import { type OrchestratorFollowUps, useOrchestratorFollowUps } from "../../hooks/useOrchestratorFollowUps";
import { type OrchestratorIdentityView, type OrchestratorTarget, projectReposQueryKey, type ProjectRepo, useProjectRepos, useSetOrchestratorIdentity } from "../../hooks/useProjectBot";
import { cloudProjectsQueryKey, workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { sameRepository } from "../../lib/cloud-project-repos";
import { clientForSessionHost } from "../../lib/host-clients";
import { addProjectFolder, type RepoAddFailure, throwRepoFailures } from "../../lib/repo-add";
import type { WorkspaceSession, WorkspaceSummary } from "../../types/workspace";

/**
 * What the bot screens (chat, setup questions, panel, repo tray) show and
 * change: a project that Orchestrator V2 shows as its orchestrator. Each
 * screen reads the bot from its props and changes it only through these
 * operations, so the screens never call a project route themselves.
 */

/** One of the bot's repos. */
export type BotViewRepo = { id: string; name: string; path: string; defaultBranch?: string; addedAt?: string; /** Part of the project's own folder, so it cannot be removed. */ fixed?: boolean };

/** The bot as the screens draw it. */
export type BotView = {
	/** Stable key: the bot's id, or the project's for a project's orchestrator. */
	id: string;
	name: string;
	/** Look token: a palette colour, optionally ".character". */
	color: string;
	createdAt?: string;
	homeSessionId?: string;
	repos: BotViewRepo[];
	/** The repos are not read yet, so an empty list says nothing. */
	reposPending?: boolean;
	/** Set for a project's orchestrator, whose panel shows and edits it. */
	objective?: string;
	/** True when this view represents a project's orchestrator in V2. */
	orchestrator?: boolean;
	/** Its look and repos were already chosen, here or on another client, so its page asks nothing. */
	setUp?: boolean;
};

/** A repo any bot or project worked in, for the setup's suggestions. */
export type BotRecentRepo = { path: string; name: string; addedAt?: string };

export type BotOps = {
	/** Someone else's orchestrator: it is shown and talked to, with nothing to edit. */
	readOnly?: boolean;
	/**
	 * Saves the bot's whole repo list, by path; paths not yet its repos are
	 * added. A path is a folder on the bot's machine, or for a cloud
	 * orchestrator (repoKind "github") a GitHub repository's URL.
	 */
	saveRepos: (paths: string[]) => Promise<unknown>;
	/**
	 * What a repo is: a folder on the bot's machine (the default), or a GitHub
	 * repository the organization's GitHub App grants, for an orchestrator in
	 * Orchestrator Cloud (cloudOrgId). The repo screens offer their sources by it.
	 */
	repoKind?: "folder" | "github";
	cloudOrgId?: string;
	/**
	 * The self-hosted machine the bot runs on, when not this one: its repos are
	 * folders there, so they are picked from that machine's folders and checked
	 * by its daemon, and this machine's folders are never offered.
	 */
	host?: { id: string; label: string };
	savingRepos: boolean;
	reposError: unknown;
	/** Renames the bot or changes its look. */
	update: (patch: { name?: string; color?: string }) => void;
	updating: boolean;
	updateError: unknown;
	/** Present when the bot has an objective to edit (a project's orchestrator). */
	setObjective?: (objective: string) => void;
	/** Repos the user has worked in, newest first, for the setup's suggestions. */
	recentRepos: BotRecentRepo[];
	/** The sessions the bot started, newest first. */
	sessions: { data?: WorkspaceSession[]; isLoading: boolean; failed: boolean };
	/** Those and the ended ones, so a PR tab outlives its session. */
	prSessions?: WorkspaceSession[];
	/** A project orchestrator's routines, with their next and last runs. */
	routines?: {
		data?: ProjectRoutine[];
		failed: boolean;
		/** Pauses or resumes one routine; absent where routines can't be changed from here. */
		setPaused?: (routineId: string, paused: boolean) => void;
		/** The routines whose pause is being saved. */
		pausing?: readonly string[];
	};
	/** A project orchestrator's reminders and watches, shown in the panel and under the replies that set them up. */
	followUps?: OrchestratorFollowUps;
	/** What a project orchestrator's workers wait on the user for, for the overview card. */
	needsYou?: NeedsYouItem[];
};

/** A routine as the panel shows it. */
type RoutineResponse = components["schemas"]["RoutineResponse"];
export type ProjectRoutine = Pick<RoutineResponse, "id" | "name" | "instruction" | "scheduleText" | "paused"> & Partial<RoutineResponse>;

/** Whether a zone is this computer's, also under another of its names (Asia/Kolkata and Asia/Calcutta). */
function isLocalTimeZone(zone: string): boolean {
	const here = Intl.DateTimeFormat().resolvedOptions().timeZone;
	if (zone === here) return true;
	try {
		const canonical = (timeZone: string) => new Intl.DateTimeFormat("en", { timeZone }).resolvedOptions().timeZone;
		return canonical(zone) === canonical(here);
	} catch {
		return false;
	}
}

/** How often the panel re-reads routines, so a routine the orchestrator just set up appears and its last run stays current. */
export const PROJECT_ROUTINES_REFRESH_MS = 30_000;

const BotOpsContext = createContext<BotOps | null>(null);

/** The operations of the bot the screen shows. */
export function useBotOps(): BotOps {
	const ops = useContext(BotOpsContext);
	if (!ops) throw new AoError("BOT_OPS_PROVIDER_MISSING", "useBotOps needs a BotOpsProvider");
	return ops;
}

/** The bot's operations, or null outside a bot's screen. */
export function useOptionalBotOps(): BotOps | null {
	return useContext(BotOpsContext);
}

export function BotOpsProvider({ ops, children }: { ops: BotOps; children: ReactNode }) {
	return <BotOpsContext.Provider value={ops}>{children}</BotOpsContext.Provider>;
}

/** The id a project's orchestrator has on the bot screens, apart from an equal id on another machine. */
export function projectBotViewId(workspace: Pick<WorkspaceSummary, "id" | "hostId">): string {
	return workspace.hostId ? `${workspace.hostId}:${workspace.id}` : workspace.id;
}

/** A project's orchestrator as the bot screens draw it. */
export function projectBotView(workspace: WorkspaceSummary, bot: OrchestratorIdentityView, repos: ProjectRepo[] | undefined, homeSessionId?: string): BotView {
	return {
		id: projectBotViewId(workspace),
		name: bot.name,
		color: bot.color,
		// A project's orchestrator starts with its chat, so its chat's time opens the thread.
		createdAt: workspace.sessions.find((session) => session.id === homeSessionId)?.createdAt,
		homeSessionId,
		objective: bot.objective ?? "",
		orchestrator: true,
		setUp: bot.setUp,
		repos: (repos ?? []).map(projectRepoView),
		reposPending: !repos,
	};
}

/** A project's repo as the bot screens list it. */
export function projectRepoView(repo: ProjectRepo): BotViewRepo {
	return { id: repo.name, name: repo.name, path: repo.sourcePath || repo.relativePath, fixed: repo.origin !== "added" };
}

/**
 * A project's orchestrator's operations: its look, name and objective through
 * PATCH /projects/{id}/identity, its repos through /projects/{id}/repos, and its
 * sessions from the project. On its daemon (target.hostId) or in Orchestrator
 * Cloud (target.cloudOrgId), with the same operations. `routines: false` skips
 * reading its routines, for a screen that only edits its repos (Settings).
 */
export function useProjectBotOps(workspace: WorkspaceSummary, target: OrchestratorTarget = {}, homeSessionId?: string, hostLabel?: string, { routines: readRoutines = true }: { routines?: boolean } = {}): BotOps {
	const projectId = workspace.id;
	const hostId = target.hostId;
	const cloudOrgId = target.cloudOrgId;
	const queryClient = useQueryClient();
	const setBot = useSetOrchestratorIdentity(projectId, target);
	// The control plane answers a guest's reads of these with a refusal.
	const readOnly = Boolean(workspace.shared);
	const repos = useProjectRepos(projectId, target, !readOnly);
	const { client: cloudClient, userId } = useCloudCp(Boolean(cloudOrgId));
	const granted = useCloudGitHubAppRepositories(cloudOrgId, Boolean(cloudOrgId) && !readOnly);
	// Kept per account: the next person to sign in here may not be allowed to read them.
	const routinesScope = cloudOrgId ? `cloud:${cloudOrgId}:${userId}` : (hostId ?? "local");
	const routinesKey = ["project-routines", routinesScope, projectId];
	const routines = useQuery({
		queryKey: routinesKey,
		queryFn: async (): Promise<ProjectRoutine[]> => {
			if (cloudOrgId) {
				const { routines } = await cloudClient.listProjectRoutines(cloudOrgId, projectId);
				// Its schedule is in the zone it was set up in, named when that is not this computer's.
				return routines
					.filter((r) => !r.objectiveManaged)
					.map((r) => ({
						...r,
						scheduleText: isLocalTimeZone(r.timezone) ? r.scheduleText : `${r.scheduleText} (${r.timezone})`,
						nextRunAt: r.paused ? undefined : r.nextRunAt,
					}));
			}
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{id}/routines", { params: { path: { id: projectId } } });
			if (error) throw error;
			// Routines Orchestrator set up for the objective are how the orchestrator works; the user sees what they bring, not them.
			return (data.routines ?? []).filter((routine) => !routine.objectiveManaged);
		},
		refetchInterval: PROJECT_ROUTINES_REFRESH_MS,
		retry: false,
		// A guest can't read them, and only a V2 orchestrator has any in Cloud.
		enabled: readRoutines && (!cloudOrgId || (!readOnly && workspace.cloudOrchestratorMode === "v2")),
	});
	const followUps = useOrchestratorFollowUps(projectId, target, {
		enabled: readRoutines && (!cloudOrgId || workspace.cloudOrchestratorMode === "v2"),
		readOnly,
	});
	const needsYou = useNeedsYou(projectId, target, workspace.sessions, readRoutines && !readOnly);
	// Every routine with a pause still saving: the mutation itself only names the latest.
	const [pausing, setPausing] = useState<readonly string[]>([]);
	const pauseKey = ["project-routine-pause", routinesScope, projectId];
	const pauseRoutine = useMutation({
		mutationKey: pauseKey,
		mutationFn: async ({ routineId, paused }: { routineId: string; paused: boolean }) => {
			if (cloudOrgId) {
				await cloudClient.pauseProjectRoutine(cloudOrgId, projectId, routineId, paused);
				return;
			}
			const { error } = await clientForSessionHost(hostId).POST("/api/v1/projects/{id}/routines/{routineId}/pause", {
				params: { path: { id: projectId, routineId } },
				body: { paused },
			});
			if (error) throw error;
		},
		// The switch moves at once; a refused change puts it back.
		onMutate: async ({ routineId, paused }) => {
			setPausing((ids) => [...ids, routineId]);
			await queryClient.cancelQueries({ queryKey: routinesKey });
			const before = queryClient.getQueryData<ProjectRoutine[]>(routinesKey)?.find((r) => r.id === routineId)?.paused;
			queryClient.setQueryData<ProjectRoutine[]>(routinesKey, (list) => list?.map((r) => (r.id === routineId ? { ...r, paused } : r)));
			return { before };
		},
		// Only the refused routine goes back: another routine's pause may still be saving.
		onError: (_error, { routineId }, context) => {
			const before = context?.before;
			if (before === undefined) return;
			queryClient.setQueryData<ProjectRoutine[]>(routinesKey, (list) => list?.map((r) => (r.id === routineId ? { ...r, paused: before } : r)));
		},
		onSettled: (_data, _error, { routineId }) => {
			setPausing((ids) => ids.filter((id) => id !== routineId));
			// A re-read while another pause is saving would undo that switch; the last one to settle re-reads.
			if (queryClient.isMutating({ mutationKey: pauseKey }) > 1) return;
			return queryClient.invalidateQueries({ queryKey: routinesKey });
		},
	});
	const save = useMutation({
		mutationFn: async (paths: string[]) => {
			// Every new repo is tried, so one that fails leaves the others in. Nothing is removed unless they all joined.
			const failures: RepoAddFailure[] = [];
			let tried = 0;
			if (cloudOrgId) {
				const current = repos.data ?? [];
				const sourceOf = (repo: ProjectRepo) => repo.sourcePath || repo.repo;
				try {
					// Added first, then removed: a repo that replaces the main one
					// joins before the main one leaves, so the project is never empty
					// on the way.
					let grants = granted.data ?? (await granted.refetch()).data ?? [];
					for (const url of paths) {
						if (current.some((repo) => sameRepository(sourceOf(repo), url))) continue;
						tried += 1;
						try {
							let grant = grants.find((repo) => sameRepository(repo.htmlUrl, url));
							if (!grant) {
								// A repository made a moment ago (an uploaded folder) is not in the list this render holds: read it again.
								grants = (await granted.refetch()).data ?? [];
								grant = grants.find((repo) => sameRepository(repo.htmlUrl, url));
							}
							if (!grant) throw new AoError("CLOUD_REPO_NOT_GRANTED", `Orchestrator can't see ${url} on GitHub. Give the Orchestrator GitHub App access to it, then add it again.`);
							await cloudClient.addProjectRepository(cloudOrgId, projectId, grant.githubRepositoryId);
						} catch (error) {
							failures.push({ repo: url, error });
						}
					}
					throwRepoFailures(failures, tried);
					for (const repo of current) {
						if (paths.some((url) => sameRepository(sourceOf(repo), url))) continue;
						await cloudClient.removeProjectRepository(cloudOrgId, projectId, repo.name);
					}
				} finally {
					await Promise.all([
						queryClient.invalidateQueries({ queryKey: cloudProjectsQueryKey }),
						queryClient.invalidateQueries({ queryKey: projectReposQueryKey(projectId, target) }),
					]);
				}
				return;
			}
			const client = clientForSessionHost(hostId);
			const current = repos.data ?? [];
			// Repos the daemon matched to a wanted folder under another spelling of its path: they stay.
			const kept = new Set<string>();
			const sourceOf = (repo: ProjectRepo) => repo.sourcePath || repo.relativePath;
			try {
				for (const path of paths) {
					if (current.some((repo) => sourceOf(repo) === path)) continue;
					tried += 1;
					try {
						const { added, name } = await addProjectFolder(projectId, path, hostId);
						if (!added && name) kept.add(name);
					} catch (error) {
						failures.push({ repo: path, error });
					}
				}
				throwRepoFailures(failures, tried);
				// Only repos added to the project can leave it; a scanned one is its folder's own.
				for (const repo of current) {
					if (paths.includes(sourceOf(repo)) || kept.has(repo.name) || repo.origin !== "added") continue;
					const { error } = await client.DELETE("/api/v1/projects/{id}/repos/{name}", { params: { path: { id: projectId, name: repo.name } } });
					if (error) throw error;
				}
			} finally {
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) }),
					queryClient.invalidateQueries({ queryKey: projectReposQueryKey(projectId, target) }),
				]);
			}
		},
	});
	return useMemo(() => {
		const started = workspace.sessions
			.filter((session) => session.id !== homeSessionId && session.kind !== "orchestrator")
			.sort((a, b) => Date.parse(b.updatedAt ?? "") - Date.parse(a.updatedAt ?? ""));
		const sessions = started.filter((session) => session.isTerminated !== true);
		return {
			...(readOnly ? { readOnly } : {}),
			saveRepos: (paths: string[]) => save.mutateAsync(paths),
			...(cloudOrgId ? { repoKind: "github" as const, cloudOrgId } : {}),
			...(hostId ? { host: { id: hostId, label: hostLabel || hostId } } : {}),
			savingRepos: save.isPending,
			reposError: save.error,
			update: (patch) => setBot.mutate(patch),
			updating: setBot.isPending,
			updateError: setBot.error,
			setObjective: (objective: string) => setBot.mutate({ objective }),
			// The setup also offers every local project's folder (BotSetup reads them).
			recentRepos: [],
			sessions: { data: sessions, isLoading: false, failed: false },
			prSessions: started,
			routines: {
				data: routines.data,
				failed: routines.isError,
				...(readOnly ? {} : { setPaused: (routineId: string, paused: boolean) => pauseRoutine.mutate({ routineId, paused }) }),
				pausing,
			},
			followUps,
			needsYou,
		};
	}, [cloudOrgId, followUps, homeSessionId, hostId, hostLabel, needsYou, pauseRoutine, pausing, readOnly, routines.data, routines.isError, save, setBot, workspace.sessions]);
}
