import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useOrchestratorMode } from "../../hooks/useOrchestratorMode";
import { isScratchpadWorkspace, type WorkspaceSummary } from "../../types/workspace";

/** A project V2 shows as a bot: a local or self-hosted one whose daemon knows bots. Cloud projects stay projects. */
export function isProjectBotWorkspace(workspace: WorkspaceSummary): boolean {
	return Boolean(workspace.identity) && !isScratchpadWorkspace(workspace) && workspace.kind !== "cloud";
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
			const id = /^\/bots\/([^/]+)$/.exec(state.location.pathname)?.[1];
			if (!id || decodeURIComponent(id) !== workspace.id) return false;
			const host = (state.location.search as { host?: string }).host;
			return (host ?? "") === (workspace.hostId ?? "");
		},
	});
}

/** Opens a project's orchestrator view, on its host when it has one. */
export function useOpenProjectBotView(workspace: Pick<WorkspaceSummary, "id" | "hostId">): () => void {
	const navigate = useNavigate();
	return () => void navigate({ to: "/bots/$botId", params: { botId: workspace.id }, search: workspace.hostId ? { host: workspace.hostId } : {} });
}
