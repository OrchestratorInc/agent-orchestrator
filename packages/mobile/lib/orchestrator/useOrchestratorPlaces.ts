import { useMemo, useRef } from "react";
import { useCloud } from "../cloud/CloudProvider";
import { CLOUD_HOST_ID } from "../cloud/mapping";
import { defaultCloudAgent } from "../cloud/agents";
import { useCloudProjectOffer } from "../cloud/useCanCreateCloudProject";
import { useExperiment } from "../experiments/store";
import { connectedSpawnHosts } from "../hostRoute";
import { useOrchestratorModes } from "../orchestratorMode";
import { useApp } from "../store";
import type { CloudReadiness } from "./CloudGate";
import { CLOUD_ORCHESTRATORS_FEATURE, machineOrchestrators, useCloudOrchestrators } from "./backend";
import { ORCHESTRATOR_V2_EXPERIMENT } from "./useOrchestratorPresentation";
import type { OrchestratorPlace } from "./NewOrchestratorFlow";

/** Whether this phone's organization can make an orchestrator in Orchestrator Cloud. */
export function useCloudOrchestratorOffer(): boolean {
	const offered = useCloudProjectOffer() === "yes";
	const features = useCloud().org?.offering?.features;
	return offered && Boolean(features?.includes(CLOUD_ORCHESTRATORS_FEATURE));
}

/** Whether something new in Cloud is an orchestrator here, not a project. */
export function useMakesCloudOrchestrators(): boolean {
	const on = useExperiment(ORCHESTRATOR_V2_EXPERIMENT);
	return useCloudOrchestratorOffer() && on;
}

/** Whether Orchestrator Cloud can hold a new orchestrator now, or what it needs first. */
function useCloudReadiness(): CloudReadiness {
	const { status, connections, connectionsLoaded, connectionsError } = useCloud();
	const project = useCloudProjectOffer();
	const offered = useCloudOrchestratorOffer();
	if (status === "signed-out") return "signIn";
	if (status === "error") return "failed";
	if (status !== "ready" || project === "pending") return "loading";
	if (!offered) return "plan";
	// A list that never loaded is not a missing agent.
	if (!connectionsLoaded) return connectionsError ? "failed" : "loading";
	return defaultCloudAgent(connections) ? "ready" : "agent";
}

/** Where a new orchestrator can live, the Orchestrator V2 machines out of reach, and where only a project can be made. */
export function useOrchestratorPlaces(): { places: OrchestratorPlace[]; offline: { id: string; label: string }[]; cloud: CloudReadiness; elsewhere: { id: string; label: string }[] } {
	const { hostStates, cloud } = useApp();
	const modeOf = useOrchestratorModes();
	const cloudProjects = useCloudProjectOffer() === "yes";
	const cloudOffered = useCloudOrchestratorOffer();
	const cloudBackend = useCloudOrchestrators();
	const readiness = useCloudReadiness();
	// A place once offered stays through a reconnect, so what was entered for it keeps.
	const seen = useRef(new Map<string, OrchestratorPlace>());
	return useMemo(() => {
		const open = connectedSpawnHosts(hostStates);
		const now = new Map<string, OrchestratorPlace>();
		for (const { id, label } of open) {
			const host = hostStates.find((item) => item.hostId === id);
			if (modeOf(id) !== "v2" || !host?.config) continue;
			const before = seen.current.get(id);
			const backend = before?.config === host.config ? before.backend : machineOrchestrators(host.config);
			now.set(id, { id, label, backend, config: host.config, connected: true, projects: host.projects });
		}
		if (cloudOffered && cloudBackend) now.set(CLOUD_HOST_ID, { id: CLOUD_HOST_ID, label: "Cloud", backend: cloudBackend, connected: true, projects: cloud?.projects ?? [] });
		for (const [id, place] of seen.current) if (!now.has(id)) now.set(id, { ...place, connected: false });
		seen.current = now;
		return {
			places: [...now.values()].sort((a, b) => Number(a.backend.cloud) - Number(b.backend.cloud)),
			offline: hostStates.filter((host) => !now.has(host.hostId) && modeOf(host.hostId) === "v2").map((host) => ({ id: host.hostId, label: host.name })),
			cloud: readiness,
			elsewhere: [
				...open.filter((item) => modeOf(item.id) !== "v2").map(({ id, label }) => ({ id, label })),
				...(cloudProjects && !cloudOffered ? [{ id: CLOUD_HOST_ID, label: "Cloud" }] : []),
			],
		};
	}, [cloud?.projects, cloudBackend, cloudOffered, cloudProjects, hostStates, modeOf, readiness]);
}
