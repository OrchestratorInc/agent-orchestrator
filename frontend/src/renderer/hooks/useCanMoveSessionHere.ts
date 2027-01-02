import { SESSION_SIGN_IN_AGENT } from "../lib/cloud-agents";
import { CLOUD_BRANCH_FEATURE } from "../lib/move-session";
import { isOrchestratorSession, sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { useIsCloudSessionCreator } from "./useCloudAgentSwitch";
import { useCloudGate } from "./useCloudGate";
import { useCloudOffering } from "./useCloudOffering";

/**
 * Whether a session can move from Orchestrator Cloud to this computer (the
 * session menu's Move to this computer, and the free-hour-used card's Move
 * back): a live worker this person started in Cloud, in their own
 * organization, once its Cloud can push a session's branch.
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
		session.provider !== SESSION_SIGN_IN_AGENT &&
		!isOrchestratorSession(session) &&
		sessionIsActive(session)
	);
}
