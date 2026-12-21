import { useExperiment } from "../experiments/store";
import { useOrchestratorMode } from "../orchestratorMode";
import { orchestratorPresentation, type OrchestratorIdentity, type OrchestratorPresentation } from "./identity";

/** The id of the experiment that shows V2 orchestrators' names and faces. */
export const ORCHESTRATOR_V2_EXPERIMENT = "orchestrator-v2";

/** How to show a machine's orchestrator now: its own name and face on a V2 machine with the experiment on, else its project. */
export function useOrchestratorPresentation(hostId: string | null | undefined, projectName: string, identity: OrchestratorIdentity | undefined): OrchestratorPresentation {
	const mode = useOrchestratorMode(hostId);
	const on = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	return orchestratorPresentation(on ? mode : "v1", projectName, identity);
}
