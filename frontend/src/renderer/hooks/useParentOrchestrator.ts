import { showsInV2 } from "../components/projectbots/ProjectBotsSidebar";
import { type OrchestratorMode, useOrchestratorMode } from "./useOrchestratorMode";
import { type ParentOrchestrator, useWorkspaceScope, type WorkspaceScope } from "./useWorkspaceQuery";

export function shownParentOrchestrator(scope: WorkspaceScope | undefined, mode: OrchestratorMode): ParentOrchestrator | undefined {
	return scope?.parent && showsInV2(scope.parent.project, mode) ? scope.parent : undefined;
}

export function useParentOrchestrator(sessionId: string, hostId?: string): ParentOrchestrator | undefined {
	return shownParentOrchestrator(useWorkspaceScope(undefined, sessionId, hostId).data, useOrchestratorMode());
}
