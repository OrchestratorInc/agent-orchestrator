import { createContext } from "react";
import { useNavigate } from "@tanstack/react-router";
import { projectBotTarget, showsInV2 } from "../components/projectbots/ProjectBotsSidebar";
import { isOrchestratorSession, isProjectBotWorkspace, isScratchpadWorkspace, type WorkspaceSession } from "../types/workspace";
import type { OrchestratorMode } from "./useOrchestratorMode";
import { useProjectOrchestratorAction } from "./useProjectOrchestratorAction";
import type { ProjectOrchestrator, WorkspaceScope } from "./useWorkspaceQuery";

export type SessionOrchestrator = ProjectOrchestrator & { inV2: boolean };

/** The orchestrator the open worker belongs to, for the crumb before its tab. */
export const SessionOrchestratorContext = createContext<SessionOrchestrator | undefined>(undefined);

/**
 * The orchestrator a worker belongs to, on this computer, a remote host or Cloud:
 * the one that started it, or else its own project's, as the sidebar groups it.
 * V1 has one only while an orchestrator runs or can resume.
 */
export function sessionOrchestrator(scope: WorkspaceScope | undefined, mode: OrchestratorMode, viewed?: WorkspaceSession): SessionOrchestrator | undefined {
	const session = scope?.session ?? viewed;
	const own = scope?.guestProject ?? (session && !isOrchestratorSession(session) ? scope?.project : undefined);
	const candidates = [scope?.parent, own && !isScratchpadWorkspace(own) ? { project: own, orchestrator: scope?.orchestrator } : undefined];
	for (const candidate of candidates) {
		if (!candidate) continue;
		const inV2 = showsInV2(candidate.project, mode) && isProjectBotWorkspace(candidate.project);
		if (inV2 || candidate.orchestrator) return { ...candidate, inV2 };
	}
	return undefined;
}

/** Opens an orchestrator from a worker's top bar: its V2 page, or in V1 its session, resumed or started as needed. */
export function useSessionOrchestratorAction({ inV2, ...target }: Omit<Parameters<typeof useProjectOrchestratorAction>[0], "source"> & { inV2: boolean }) {
	const navigate = useNavigate();
	const action = useProjectOrchestratorAction({ ...target, source: "topbar" });
	return {
		...action,
		busy: !inV2 && (action.isSpawning || action.isProjectRestarting || action.isProvisioning),
		open: () => {
			if (inV2 && target.projectId) void navigate(projectBotTarget({ id: target.projectId, hostId: target.hostId }));
			else action.openOrchestrator();
		},
	};
}
