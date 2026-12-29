import { useCallback } from "react";
import { useOrchestratorMode, useOrchestratorModes, type OrchestratorMode } from "../orchestratorMode";
import { orchestratorPresentation, type OrchestratorIdentity, type OrchestratorPresentation } from "./identity";
import { useOrchestratorV2 } from "./v2Setting";

const V1_EVERYWHERE = (): OrchestratorMode => "v1";

/** Each machine's mode as the phone shows it: "v1" everywhere while V2 is off. */
export function useShownOrchestratorModes(): (hostId: string | null | undefined) => OrchestratorMode {
	const on = useOrchestratorV2();
	const modeOf = useOrchestratorModes();
	return on ? modeOf : V1_EVERYWHERE;
}

/** How to show a machine's orchestrator now: its own name and face on a V2 machine with V2 on, else its project. */
export function useOrchestratorPresentation(hostId: string | null | undefined, projectName: string, identity: OrchestratorIdentity | undefined): OrchestratorPresentation {
	const mode = useOrchestratorMode(hostId);
	const on = useOrchestratorV2();
	return orchestratorPresentation(on ? mode : "v1", projectName, identity);
}

/** The name each project's orchestrator shows under now, for a list of them. */
export function useOrchestratorNames(): (project: { hostId?: string; name: string; identity?: OrchestratorIdentity }) => string {
	const modeOf = useShownOrchestratorModes();
	return useCallback((project) => orchestratorPresentation(modeOf(project.hostId), project.name, project.identity).name, [modeOf]);
}
