import { totalMemory } from "expo-device";
import { CLOUD_APPEARANCE, CLOUD_HOST_ID, type CloudEnvironment } from "./cloud/mapping";
import { setExperiment, setExperimentsEnabled } from "./experiments/store";
import type { HostedOrchestrator, HostedProject, HostedSession } from "./hostedRows";
import { UNKNOWN_PHONE_NETWORK } from "./linkHealth";
import { claimOrchestratorIntro } from "./orchestrator/intro";
import { setOrchestratorMode } from "./orchestratorMode";
import type { HostSnapshot } from "./otherHosts";
import { rows } from "./syntheticRows";
import type { useApp } from "./store";

const localId = "lab-local";
const localAppearance = { symbol: "laptop" } as const;
const colors = ["blue", "amber", "green", "violet"];
const noop = async () => {};
const disconnected = async (): Promise<never> => { throw new Error("Offline board"); };

export function boardFixture(): ReturnType<typeof useApp> {
	setExperimentsEnabled(true);
	setExperiment("orchestrator-v2", true);
	setOrchestratorMode(localId, "v2");
	void claimOrchestratorIntro();

	const allProjects: HostedProject[] = [];
	const allOrchestrators: HostedOrchestrator[] = [];
	const allSessions: HostedSession[] = rows.map((row) => {
		const { hostId, hostName, projectId } = row;
		const hostAppearance = hostId === CLOUD_HOST_ID ? CLOUD_APPEARANCE : localAppearance;
		const parentSessionId = "owner-" + projectId;
		if (!allProjects.some((item) => item.hostId === hostId && item.id === projectId)) {
			const index = allProjects.length;
			const identity = {
				orchestratorId: parentSessionId, name: "Pilot " + projectId, nameSet: true,
				color: colors[index % colors.length], setUp: true, chatUnsupported: false,
			};
			allProjects.push({ id: projectId, hostId, hostName, hostAppearance, name: projectId, identity });
			allOrchestrators.push({
				id: parentSessionId, hostId, hostName, projectId, projectName: projectId, identity,
				mode: "chat", status: index % 3 ? "idle" : "working", hasRuntime: true,
			});
		}
		return { ...row, hostAppearance, parentSessionId };
	});
	const onHost = (hostId: string) => ({
		projects: allProjects.filter((item) => item.hostId === hostId),
		sessions: allSessions.filter((item) => item.hostId === hostId),
		orchestrators: allOrchestrators.filter((item) => item.hostId === hostId),
	});
	const local: HostSnapshot = {
		...onHost(localId), hostId: localId,
		name: rows.find((row) => row.hostId === localId)?.hostName ?? "Long machine label for QA", appearance: localAppearance,
		config: null, endpoints: [], reach: { phase: "connected", attempting: false }, connection: "open",
		loading: false, error: null, errorStatus: null, projectsKnown: true, orchestratorId: null,
		stats: {}, notificationsUnread: 0, lastSyncAt: 0,
	};
	const cloudRow = rows.find((row) => row.hostId === CLOUD_HOST_ID);
	const cloud: CloudEnvironment | null = cloudRow ? {
		...onHost(CLOUD_HOST_ID), hostId: CLOUD_HOST_ID, name: cloudRow.hostName, appearance: CLOUD_APPEARANCE, connection: "open",
	} : null;
	console.log("Offline board", allSessions.length, allProjects.length, totalMemory);
	return {
		...local, configured: true, paired: true, machine: localId, currentHostId: localId, selectedHostName: local.name,
		hostStates: [local], allSessions, allProjects, allOrchestrators, cloud, configResolved: true,
		activeEndpoints: [], archive: null, activeProjectId: "all", unreachable: false, linkHealth: "ok",
		phoneOffline: false, phoneNetwork: UNKNOWN_PHONE_NETWORK, getLastSyncAt: () => 0, getPrimaryLastSyncAt: () => 0,
		configForHost: () => null, reloadConfig: async () => null, waitForConnection: disconnected,
		switchHost: noop, refresh: noop, refreshHost: noop, refreshAll: noop, reloadHostMetadata: noop,
		setActiveProject: noop, spawn: disconnected, launchConductor: disconnected, merge: noop, kill: noop,
		renameWorker: noop, setWorkerPinned: noop, setWorkerRead: noop, restore: noop, resumeAgent: noop, send: noop,
	};
}
