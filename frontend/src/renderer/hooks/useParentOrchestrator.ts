import { showsInV2 } from "../components/projectbots/ProjectBotsSidebar";
import { type OrchestratorMode, useOrchestratorMode } from "./useOrchestratorMode";
import type { WorkspaceSession } from "../types/workspace";
import { type ParentOrchestrator, useWorkspaceScope, type WorkspaceScope } from "./useWorkspaceQuery";

export function shownParentOrchestrator(scope: WorkspaceScope | undefined, mode: OrchestratorMode): ParentOrchestrator | undefined {
	return scope?.parent && showsInV2(scope.parent.project, mode) ? scope.parent : undefined;
}

export function useParentOrchestrator(session: WorkspaceSession): ParentOrchestrator | undefined {
	return shownParentOrchestrator(useWorkspaceScope(undefined, session.id, session.hostId, session).data, useOrchestratorMode());
}
