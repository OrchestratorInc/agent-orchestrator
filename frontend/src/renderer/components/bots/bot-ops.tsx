import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { AoError } from "../../../../../packages/shared/telemetry/ao-error";
import { type OrchestratorIdentityView, projectReposQueryKey, type ProjectRepo, useProjectRepos, useSetOrchestratorIdentity } from "../../hooks/useProjectBot";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { clientForSessionHost } from "../../lib/host-clients";
import type { WorkspaceSession, WorkspaceSummary } from "../../types/workspace";

/**
 * What the bot screens (chat, setup questions, panel, repo tray) show and
 * change: a project that Orchestrator V2 shows as its orchestrator. Each
 * screen reads the bot from its props and changes it only through these
 * operations, so the screens never call a project route themselves.
 */

/** One of the bot's repos. */
export type BotViewRepo = { id: string; name: string; path: string; defaultBranch?: string; addedAt?: string };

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
	/** Set for a project's orchestrator, whose panel shows and edits it. */
	objective?: string;
};

/** A repo any bot or project worked in, for the setup's suggestions. */
export type BotRecentRepo = { path: string; name: string; addedAt?: string };

export type BotOps = {
	/** Saves the bot's whole repo list, by folder; folders not yet its repos are added. */
	saveRepos: (paths: string[]) => Promise<unknown>;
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
};

const BotOpsContext = createContext<BotOps | null>(null);

/** The operations of the bot the screen shows. */
export function useBotOps(): BotOps {
	const ops = useContext(BotOpsContext);
	if (!ops) throw new AoError("BOT_OPS_PROVIDER_MISSING", "useBotOps needs a BotOpsProvider");
	return ops;
}

export function BotOpsProvider({ ops, children }: { ops: BotOps; children: ReactNode }) {
	return <BotOpsContext.Provider value={ops}>{children}</BotOpsContext.Provider>;
}

/** A project's orchestrator as the bot screens draw it. */
export function projectBotView(workspace: WorkspaceSummary, bot: OrchestratorIdentityView, repos: ProjectRepo[], homeSessionId?: string): BotView {
	return {
		id: workspace.hostId ? `${workspace.hostId}:${workspace.id}` : workspace.id,
		name: bot.name,
		color: bot.color,
		homeSessionId,
		objective: bot.objective ?? "",
		repos: repos.map((repo) => ({
			id: repo.name,
			name: repo.name,
			path: repo.sourcePath || repo.relativePath,
		})),
	};
}

/**
 * A project's orchestrator's operations: its look, name and objective through
 * PATCH /projects/{id}/identity, its repos through /projects/{id}/repos, and its
 * sessions from the project.
 */
export function useProjectBotOps(workspace: WorkspaceSummary, hostId?: string, homeSessionId?: string): BotOps {
	const projectId = workspace.id;
	const queryClient = useQueryClient();
	const setBot = useSetOrchestratorIdentity(projectId, hostId);
	const repos = useProjectRepos(projectId, hostId);
	const save = useMutation({
		mutationFn: async (paths: string[]) => {
			const client = clientForSessionHost(hostId);
			const current = repos.data ?? [];
			const sourceOf = (repo: ProjectRepo) => repo.sourcePath || repo.relativePath;
			try {
				for (const path of paths) {
					if (current.some((repo) => sourceOf(repo) === path)) continue;
					const { error } = await client.POST("/api/v1/projects/{id}/repos", { params: { path: { id: projectId } }, body: { path } });
					if (error) throw error;
				}
				// Only repos added to the project can leave it; a scanned one is its folder's own.
				for (const repo of current) {
					if (paths.includes(sourceOf(repo)) || repo.origin !== "added") continue;
					const { error } = await client.DELETE("/api/v1/projects/{id}/repos/{name}", { params: { path: { id: projectId, name: repo.name } } });
					if (error) throw error;
				}
			} finally {
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) }),
					queryClient.invalidateQueries({ queryKey: projectReposQueryKey(projectId, hostId) }),
				]);
			}
		},
	});
	return useMemo(() => {
		const sessions = workspace.sessions
			.filter((session) => session.id !== homeSessionId && session.kind !== "orchestrator" && session.isTerminated !== true)
			.sort((a, b) => Date.parse(b.updatedAt ?? "") - Date.parse(a.updatedAt ?? ""));
		return {
			saveRepos: (paths: string[]) => save.mutateAsync(paths),
			savingRepos: save.isPending,
			reposError: save.error,
			update: (patch) => setBot.mutate(patch),
			updating: setBot.isPending,
			updateError: setBot.error,
			setObjective: (objective: string) => setBot.mutate({ objective }),
			// The setup also offers every local project's folder (BotSetup reads them).
			recentRepos: [],
			sessions: { data: sessions, isLoading: false, failed: false },
		};
	}, [homeSessionId, save, setBot, workspace.sessions]);
}
