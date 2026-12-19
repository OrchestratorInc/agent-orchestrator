import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter, useRouterState } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { useWorkspaceQuery, workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { useUiStore } from "../../stores/ui-store";
import { isScratchpadWorkspace, type WorkspaceSummary } from "../../types/workspace";

/**
 * A project V2 shows as a bot: a local or self-hosted one whose daemon knows
 * bots, or a cloud one whose control plane offers orchestrators, as long as
 * its orchestrator agent can run in Chat. A project on an agent with no Chat
 * UI, a standalone agent and a project shared from another organization stay
 * as they are.
 */
export function isProjectBotWorkspace(workspace: WorkspaceSummary): boolean {
	return Boolean(workspace.identity) && workspace.identity?.chatUnsupported !== true && !isScratchpadWorkspace(workspace) && !workspace.standaloneAgent && !workspace.shared;
}

/** The orchestrator a project shows as in V2, or undefined in V1 and for projects V2 leaves as they are. */
export function useProjectOrchestratorBot(workspace: WorkspaceSummary): WorkspaceSummary["identity"] | undefined {
	const mode = useOrchestratorMode();
	return mode === "v2" && isProjectBotWorkspace(workspace) ? workspace.identity : undefined;
}

/** Whether the orchestrator view of this project is the page showing. */
export function useProjectBotViewActive(workspace: Pick<WorkspaceSummary, "id" | "hostId">, enabled: boolean): boolean {
	return useRouterState({
		select: (state) => {
			if (!enabled) return false;
			const id = /^\/orchestrators\/([^/]+)$/.exec(state.location.pathname)?.[1];
			if (!id || decodeURIComponent(id) !== workspace.id) return false;
			const host = (state.location.search as { host?: string }).host;
			return (host ?? "") === (workspace.hostId ?? "");
		},
	});
}

/** Opens a project's orchestrator view, on its host when it has one. */
export function useOpenProjectBotView(workspace: Pick<WorkspaceSummary, "id" | "hostId">): () => void {
	const navigate = useNavigate();
	return () => void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: workspace.id }, search: workspace.hostId ? { host: workspace.hostId } : {} });
}

export type ProjectOrchestratorFace = { id: string; name: string; color: string };

/**
 * The projects' orchestrators as faces only, for the collapsed sidebar rail,
 * where the project list is hidden. Each is drawn by `renderOrchestrator` in
 * the rail's own button. Nothing in V1.
 */
export function ProjectOrchestratorsRail({ renderOrchestrator }: { renderOrchestrator: (props: { orchestrator: ProjectOrchestratorFace; active: boolean; open: () => void }) => ReactNode }) {
	const mode = useOrchestratorMode();
	return mode === "v2" ? <OrchestratorFaces renderOrchestrator={renderOrchestrator} /> : null;
}

function OrchestratorFaces({ renderOrchestrator }: Parameters<typeof ProjectOrchestratorsRail>[0]) {
	const navigate = useNavigate();
	const { data: workspaces = [] } = useWorkspaceQuery();
	// The orchestrator whose view is showing, keyed "host:id" (the host empty on this machine).
	const showing = useRouterState({
		select: (state) => {
			const id = /^\/orchestrators\/([^/]+)$/.exec(state.location.pathname)?.[1];
			if (!id) return undefined;
			const host = (state.location.search as { host?: string }).host;
			return `${host ?? ""}:${decodeURIComponent(id)}`;
		},
	});
	return (
		<>
			{workspaces.filter(isProjectBotWorkspace).map((workspace) => {
				const key = `${workspace.hostId ?? ""}:${workspace.id}`;
				return renderOrchestrator({
					orchestrator: { id: key, name: workspace.identity?.name ?? workspace.name, color: workspace.identity?.color ?? "" },
					active: key === showing,
					open: () => void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: workspace.id }, search: workspace.hostId ? { host: workspace.hostId } : {} }),
				});
			})}
		</>
	);
}

/** The project a page belongs to: its own page, one of its sessions, or the same on a self-hosted host. */
export function projectOfPath(pathname: string): { projectId: string; hostId?: string } | undefined {
	const hosted = /^\/host\/([^/]+)\/project\/([^/]+)(?:\/|$)/.exec(pathname);
	if (hosted) return { hostId: decodeURIComponent(hosted[1]), projectId: decodeURIComponent(hosted[2]) };
	const local = /^\/projects\/([^/]+)(?:\/|$)/.exec(pathname);
	return local ? { projectId: decodeURIComponent(local[1]) } : undefined;
}

/**
 * Leaves Settings once Orchestrator V2 is on. From a project (its page, one of
 * its sessions, or its settings), it opens that project's orchestrator, whose
 * first open asks for its look and name; elsewhere it shows the page Settings
 * was over.
 */
export function useLeaveSettingsForOrchestrator(): () => void {
	const router = useRouter();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	return () => {
		const { settingsModal, leaveSettings } = useUiStore.getState();
		const fromSettings = settingsModal?.scope === "project"
			? settingsModal
			: settingsModal?.scope === "global" ? settingsModal.returnTo : undefined;
		const project = fromSettings
			? { projectId: fromSettings.projectId, hostId: fromSettings.hostId }
			: projectOfPath(router.state.location.pathname);
		leaveSettings();
		if (!project) return;
		const workspace = queryClient
			.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(project.hostId))
			?.find((candidate) => candidate.id === project.projectId);
		if (!workspace || !isProjectBotWorkspace(workspace)) return;
		void navigate({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: workspace.id }, search: project.hostId ? { host: project.hostId } : {} });
	};
}
