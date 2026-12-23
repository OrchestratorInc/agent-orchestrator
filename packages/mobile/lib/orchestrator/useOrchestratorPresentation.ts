import { useCallback } from "react";
import { useExperiment } from "../experiments/store";
import { useOrchestratorMode, useOrchestratorModes } from "../orchestratorMode";
import { orchestratorPresentation, type OrchestratorIdentity, type OrchestratorPresentation } from "./identity";

/** The id of the experiment that shows V2 orchestrators' names and faces. */
export const ORCHESTRATOR_V2_EXPERIMENT = "orchestrator-v2";

/** How to show a machine's orchestrator now: its own name and face on a V2 machine with the experiment on, else its project. */
export function useOrchestratorPresentation(hostId: string | null | undefined, projectName: string, identity: OrchestratorIdentity | undefined): OrchestratorPresentation {
	const mode = useOrchestratorMode(hostId);
	const on = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	return orchestratorPresentation(on ? mode : "v1", projectName, identity);
}

/** The name each project's orchestrator shows under now, for a list of them. */
export function useOrchestratorNames(): (project: { hostId?: string; name: string; identity?: OrchestratorIdentity }) => string {
	const on = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const modeOf = useOrchestratorModes();
	return useCallback((project) => orchestratorPresentation(on ? modeOf(project.hostId) : "v1", project.name, project.identity).name, [on, modeOf]);
}
