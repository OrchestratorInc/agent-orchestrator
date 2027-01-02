import type { QueryClient } from "@tanstack/react-query";
import { redirect } from "@tanstack/react-router";
import { projectBotTarget, showsInV2 } from "../components/projectbots/ProjectBotsSidebar";
import type { OrchestratorMode } from "../hooks/useOrchestratorMode";
import { type Settings, settingsQueryKey } from "../hooks/useSettings";
import { cachedRemoteWorkspaces, workspaceQueryKeyForHost } from "../hooks/useWorkspaceQuery";
import { CLOUD_PROJECT_KIND, isProjectBotWorkspace, newestActiveOrchestrator, type WorkspaceSummary } from "../types/workspace";

declare module "@tanstack/history" {
	interface HistoryState {
		/** "Open terminal" on an orchestrator's V2 page: its session page is wanted for as long as it is a terminal. */
		orchestratorTerminal?: boolean;
	}
}

export type SessionPlace = {
	projectId?: string;
	sessionId: string;
	hostId?: string;
	scope?: "cloud" | "local";
	/** Opened with "Open terminal" (see HistoryState). */
	terminal?: boolean;
};

/**
 * The V2 page a session route stands for, or undefined when the session keeps
 * its own page: a worker, a standalone session, V1, or an orchestrator that was
 * replaced or has ended. The V2 page shows only the live one, and may start
 * another in place of one that ended; a guest's shows only a live Chat one.
 *
 * It must only name a page that stays: the V2 route sends V1 projects back, and
 * leaves for Home when its project is not listed.
 */
export function orchestratorPageOf(place: SessionPlace, workspaces: readonly WorkspaceSummary[] | undefined, mode: OrchestratorMode) {
	const { projectId, sessionId, hostId, scope, terminal } = place;
	const holds = (workspace: WorkspaceSummary) => workspace.sessions.some((session) => session.id === sessionId);
	// The V2 page reads the first project listed under the id, so that one has to hold the session.
	const workspace = projectId
		? workspaces?.find((candidate) => candidate.id === projectId)
		: workspaces?.find((candidate) => candidate.kind !== CLOUD_PROJECT_KIND && holds(candidate));
	if (!workspace || !isProjectBotWorkspace(workspace) || !showsInV2(workspace, mode)) return undefined;
	if (scope && (scope === "cloud") !== (workspace.kind === CLOUD_PROJECT_KIND)) return undefined;
	const shown = newestActiveOrchestrator(workspace.shared ? workspace.sessions.filter((session) => session.mode === "chat") : workspace.sessions);
	if (shown?.id !== sessionId) return undefined;
	if (terminal && shown.mode !== "chat") return undefined;
	return projectBotTarget({ id: workspace.id, hostId });
}

/**
 * For a session route's beforeLoad: goes to the orchestrator's V2 page before
 * the session page is drawn, from the lists already read. What they do not hold
 * yet (Cloud projects, a first launch) is left to useOrchestratorPage.
 */
export function redirectToOrchestratorPage(
	queryClient: QueryClient,
	params: { projectId?: string; sessionId: string; hostId?: string },
	state: { linkedSession?: { scope: "cloud" | "local" }; orchestratorTerminal?: boolean } | undefined,
): void {
	const { hostId } = params;
	const settings = queryClient.getQueryData<Settings>(settingsQueryKey);
	if (!settings) return;
	const workspaces = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId))
		?? (hostId ? cachedRemoteWorkspaces(queryClient, hostId) : undefined);
	const target = orchestratorPageOf(
		{ ...params, scope: state?.linkedSession?.scope, terminal: state?.orchestratorTerminal },
		workspaces,
		settings.orchestratorMode === "v2" ? "v2" : "v1",
	);
	if (target) throw redirect({ ...target, replace: true });
}
