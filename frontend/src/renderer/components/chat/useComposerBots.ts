import { useCallback } from "react";
import { useQuery } from "@tanstack/react-query";
import { workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import { CLOUD_PROJECT_KIND, isOrchestratorSession, newestActiveOrchestrator, type WorkspaceSummary } from "../../types/workspace";
import { isProjectBotWorkspace } from "../projectbots/ProjectBotsSidebar";
import type { ComposerBot } from "./botMentions";

const NO_BOTS: ComposerBot[] = [];

/** Whether the project's orchestrator moved away: a mention goes only to one that runs on this computer. */
function movedAway({ sessions }: WorkspaceSummary): boolean {
	if (newestActiveOrchestrator(sessions)) return false;
	const last = sessions.filter(isOrchestratorSession).sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""))[0];
	return Boolean(last?.movedTo);
}

/** The other orchestrators on this computer that an orchestrator chat can mention. */
export function useComposerBots(projectId: string, enabled: boolean): ComposerBot[] | undefined {
	const select = useCallback(
		(projects: WorkspaceSummary[]) => projects
			.filter((project) => project.id !== projectId && !project.hostId && !project.cloudOrgId && project.kind !== CLOUD_PROJECT_KIND && isProjectBotWorkspace(project) && !movedAway(project))
			.map((project) => ({ id: project.id, name: project.identity!.name, look: project.identity!.color })),
		[projectId],
	);
	const { data = NO_BOTS } = useQuery<WorkspaceSummary[], Error, ComposerBot[]>({
		queryKey: workspaceQueryKeyForHost(undefined),
		enabled: false,
		select,
	});
	return enabled && data.length > 0 ? data : undefined;
}
