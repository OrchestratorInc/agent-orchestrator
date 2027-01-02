import type { CloudProject } from "../cloud/types";
import { canManageCloudOrchestrator } from "./backend";
import type { OrchestratorIdentity } from "./identity";

type CloudOwnership = { project: Pick<CloudProject, "createdByUserId" | "privateOrchestrator"> | undefined; userId: string | undefined; role: string | undefined };

/** Whether opening it first offers its name and look: a project V2 turned into an orchestrator, once, and only to its creator while they may change it. */
export function needsFirstOpenSetup(identity: OrchestratorIdentity | undefined, cloud?: CloudOwnership): boolean {
	if (!identity || identity.setUp || identity.chatUnsupported) return false;
	if (!cloud) return true;
	return canManageCloudOrchestrator(cloud.project, cloud.role) && (!cloud.project?.createdByUserId || cloud.project.createdByUserId === cloud.userId);
}
