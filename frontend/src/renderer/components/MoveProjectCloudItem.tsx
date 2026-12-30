import { useTranslation } from "react-i18next";
import { Cloud, Laptop } from "@/components/app-icons";
import { useCanMoveSessionHere } from "../hooks/useCanMoveSessionHere";
import { useCloudGate } from "../hooks/useCloudGate";
import { useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { canMoveOrchestratorToCloud, canMoveToCloud } from "../lib/cloud-suggestions/hooks";
import { useCloudSuggestionsStore } from "../lib/cloud-suggestions/store";
import { repoKey } from "../lib/repo-key";
import { CLOUD_PROJECT_KIND, isOrchestratorSession, sessionIsActive, type WorkspaceSummary } from "../types/workspace";
import { useMenuKit, type MenuEntry } from "./menu-model";

export function moveProjectCloudEntry(workspace: WorkspaceSummary): MenuEntry[] {
	return workspace.hostId || workspace.shared
		? []
		: [{ kind: "custom", id: "move-project-cloud", label: "move-project-cloud", render: () => <MoveProjectCloudItem workspace={workspace} /> }];
}

/**
 * Moves a project's orchestrator and its workers to Orchestrator Cloud, or to
 * this computer. Also offered while workers are left behind by a move that
 * stopped after the orchestrator.
 */
function MoveProjectCloudItem({ workspace }: { workspace: WorkspaceSummary }) {
	const { t } = useTranslation();
	const kit = useMenuKit();
	const { cloudEnabled } = useCloudGate(true);
	const workspaces = useWorkspaceQuery();
	const live = workspace.sessions.filter(sessionIsActive);
	const orchestrator = live.find(isOrchestratorSession);
	const cloudOrgId = (orchestrator ?? live[0])?.cloud?.orgId;
	const canMoveHere = useCanMoveSessionHere(cloudOrgId ? orchestrator ?? live[0] : undefined);
	const orchestratorLeft = cloudOrgId
		? workspaces.data?.some((other) => !other.hostId && other.kind !== CLOUD_PROJECT_KIND && workspace.repo && other.repoKey === repoKey(workspace.repo) && other.sessions.some((session) => isOrchestratorSession(session) && sessionIsActive(session)))
		: workspace.sessions.some((session) => isOrchestratorSession(session) && session.movedTo);
	const canMove = cloudOrgId
		? canMoveHere && Boolean(orchestrator || orchestratorLeft)
		: cloudEnabled && (workspace.intakeMovePending || live.some(canMoveOrchestratorToCloud) || (orchestratorLeft && live.some(canMoveToCloud)));
	if (!canMove) return null;
	return (
		<kit.Item onSelect={() => useCloudSuggestionsStore.getState().openBatchMove({ sessionIds: [], project: { id: workspace.id, name: workspace.name, cloudOrgId }, surface: "session_header" })}>
			{cloudOrgId ? <Laptop aria-hidden="true" /> : <Cloud aria-hidden="true" />}
			{cloudOrgId ? t("moveHere.menuItem") : t("move.menuItem")}
		</kit.Item>
	);
}
