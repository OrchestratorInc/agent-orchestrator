import { CLOUD_HOST_ID } from "../cloud/mapping";
import { useAppSelector } from "../store";
import { useMakesCloudOrchestrators } from "./useOrchestratorPlaces";
import { ORCHESTRATOR_V2_EXPERIMENT, useShownOrchestratorModes } from "./useOrchestratorPresentation";
import { useExperiment } from "../experiments/store";
import { ORCHESTRATOR_WORDS, PROJECT_WORDS, type ProjectWords } from "./words";

/** Cloud reads as V2 for everyone, so it needs an orchestrator to show or to offer. */
function useCloudShowsOrchestrators(): boolean {
	const on = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	const offered = useMakesCloudOrchestrators();
	const held = useAppSelector((state) => Boolean(state.cloud?.projects.some((project) => project.identity)));
	return offered || (on && held);
}

/** What one machine calls its projects. */
export function useProjectWords(hostId: string | null | undefined): ProjectWords {
	const modeOf = useShownOrchestratorModes();
	const cloud = useCloudShowsOrchestrators();
	return (hostId === CLOUD_HOST_ID ? cloud : modeOf(hostId) === "v2") ? ORCHESTRATOR_WORDS : PROJECT_WORDS;
}

/** What a place holding every machine's projects calls them: orchestrators once any machine has them. */
export function useFleetProjectWords(): ProjectWords {
	const modeOf = useShownOrchestratorModes();
	const cloud = useCloudShowsOrchestrators();
	const machine = useAppSelector((state) => state.hostStates.some((host) => modeOf(host.hostId) === "v2"));
	return cloud || machine ? ORCHESTRATOR_WORDS : PROJECT_WORDS;
}
