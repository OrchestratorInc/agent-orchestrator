import { useMemo } from "react";
import { useCloud } from "../cloud/CloudProvider";
import { isCloudHost } from "../cloud/mapping";
import { useOrchestratorModes } from "../orchestratorMode";
import { useApp } from "../store";
import { canManageCloudOrchestrator, machineOrchestrators, useCloudOrchestrators } from "./backend";
import { orchestratorPresentation } from "./identity";
import { useOrchestratorV2 } from "./v2Setting";

/** The orchestrator a route names, wherever it runs, and how to read and change it. */
export function useOrchestratorTarget(projectId: string | undefined, hostId: string | undefined) {
	const { hostStates, cloud, refreshHost } = useApp();
	const { org, projects: cloudProjects, refreshProjects } = useCloud();
	const cloudBackend = useCloudOrchestrators();
	const inCloud = isCloudHost(hostId);
	const modeOf = useOrchestratorModes();
	const on = useOrchestratorV2();
	const machine = inCloud ? undefined : hostStates.find((item) => item.hostId === hostId);
	const host = inCloud ? cloud ?? undefined : machine;
	const config = machine?.config ?? undefined;
	const backend = useMemo(() => (inCloud ? cloudBackend : config ? machineOrchestrators(config) : undefined), [cloudBackend, config, inCloud]);
	const project = host?.projects.find((item) => item.id === projectId);
	const shown = project && host ? orchestratorPresentation(on ? modeOf(host.hostId) : "v1", project.name, project.identity) : undefined;
	return {
		inCloud,
		host,
		config,
		backend,
		presentation: shown?.kind === "orchestrator" ? shown : undefined,
		readOnly: inCloud && !canManageCloudOrchestrator(cloudProjects.find((item) => item.id === projectId), org?.role),
		refresh: () => void (inCloud ? refreshProjects() : host && refreshHost(host.hostId)),
	};
}
