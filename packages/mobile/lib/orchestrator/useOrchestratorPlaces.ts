import { useMemo, useRef } from "react";
import { useCloud } from "../cloud/CloudProvider";
import { CLOUD_HOST_ID } from "../cloud/mapping";
import { useCloudProjectOffer } from "../cloud/useCanCreateCloudProject";
import { connectedSpawnHosts } from "../hostRoute";
import { useOrchestratorModes } from "../orchestratorMode";
import { useApp } from "../store";
import { CLOUD_ORCHESTRATORS_FEATURE, machineOrchestrators, useCloudOrchestrators } from "./backend";
import type { OrchestratorPlace } from "./NewOrchestratorFlow";

/** Whether this phone's organization can make an orchestrator in Orchestrator Cloud. */
export function useCloudOrchestratorOffer(): boolean {
	const offered = useCloudProjectOffer() === "yes";
	const features = useCloud().org?.offering?.features;
	return offered && Boolean(features?.includes(CLOUD_ORCHESTRATORS_FEATURE));
}

/** Where a new orchestrator can live, and where only a project can be made. */
export function useOrchestratorPlaces(): { places: OrchestratorPlace[]; elsewhere: { id: string; label: string }[] } {
	const { hostStates, cloud } = useApp();
	const modeOf = useOrchestratorModes();
	const cloudProjects = useCloudProjectOffer() === "yes";
	const cloudOffered = useCloudOrchestratorOffer();
	const cloudBackend = useCloudOrchestrators();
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
			elsewhere: [
				...open.filter((item) => modeOf(item.id) !== "v2").map(({ id, label }) => ({ id, label })),
				...(cloudProjects && !cloudOffered ? [{ id: CLOUD_HOST_ID, label: "Cloud" }] : []),
			],
		};
	}, [cloud?.projects, cloudBackend, cloudOffered, cloudProjects, hostStates, modeOf]);
}
