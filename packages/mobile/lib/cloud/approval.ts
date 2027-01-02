import { approvalStepDown } from "../../../shared/chat/cloud-approval";
import type { CloudApprovalMode } from "./types";

/**
 * The mode a Cloud message that names none runs in, as the desktop's
 * defaultApprovalMode: the project's, else what the session's trust level
 * allows. Undefined where that can't be known. Only shown, never sent.
 */
export function cloudDefaultApproval(harness: string, trust: string | undefined, projectMode?: string, offered?: readonly CloudApprovalMode[]): CloudApprovalMode | undefined {
	if (trust !== "trusted" && trust !== "standard") return undefined;
	const allowed = approvalStepDown(harness).filter((mode) => trust === "trusted" || (mode !== "bypass-permissions" && !(mode === "default" && harness === "codex")));
	const wanted = allowed.find((mode) => mode === projectMode) ?? (trust === "trusted" ? "bypass-permissions" : harness === "codex" ? "auto" : "accept-edits");
	const runs = offered ? allowed.slice(allowed.indexOf(wanted)).find((mode) => offered.includes(mode)) ?? wanted : wanted;
	return harness === "agy" && runs === "bypass-permissions" ? "auto" : runs;
}
