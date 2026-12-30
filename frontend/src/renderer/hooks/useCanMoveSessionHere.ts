import { CLOUD_BRANCH_FEATURE } from "../lib/move-session";
import { CLOUD_ORCHESTRATOR_MOVE_FEATURE } from "../lib/orchestrator-state";
import { isOrchestratorSession, sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { useIsCloudSessionCreator } from "./useCloudAgentSwitch";
import { useCloudGate } from "./useCloudGate";
import { useCloudOffering } from "./useCloudOffering";

/**
 * Whether a session can move from Orchestrator Cloud to this computer (the
 * session menu's Move to this computer, and the free-hour-used card's Move
 * back): a live session this person started in Cloud, in their own
 * organization, once its Cloud can push a session's branch and, for an
 * orchestrator, move its state.
 */
export function useCanMoveSessionHere(session: WorkspaceSession | undefined): boolean {
	// Sessions move between this computer and Orchestrator Cloud, so only they read this daemon's settings.
	const { cloudEnabled } = useCloudGate(Boolean(session && !session.hostId));
	const cloudOrgId = session?.cloud?.orgId;
	const cloudOffering = useCloudOffering(Boolean(cloudOrgId), cloudOrgId);
	const cloudCreator = useIsCloudSessionCreator(session?.cloud ? session : undefined);
	if (!session) return false;
	return (
		cloudEnabled &&
		Boolean(session.cloud && !session.cloud.shared) &&
		cloudCreator &&
		cloudOffering.features.includes(CLOUD_BRANCH_FEATURE) &&
		(!isOrchestratorSession(session) || cloudOffering.features.includes(CLOUD_ORCHESTRATOR_MOVE_FEATURE)) &&
		sessionIsActive(session)
	);
}
