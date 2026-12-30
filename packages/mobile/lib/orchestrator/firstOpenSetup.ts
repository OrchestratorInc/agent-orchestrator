import type { CloudProject } from "../cloud/types";
import type { OrchestratorIdentity } from "./identity";

/** Whether opening it first offers its name and look: a project V2 turned into an orchestrator, once, and only to its owner. */
export function needsFirstOpenSetup(identity: OrchestratorIdentity | undefined, cloudProject?: Pick<CloudProject, "createdByUserId">, userId?: string): boolean {
	if (!identity || identity.setUp || identity.chatUnsupported) return false;
	return !cloudProject?.createdByUserId || cloudProject.createdByUserId === userId;
}
