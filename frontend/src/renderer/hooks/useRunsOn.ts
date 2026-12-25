import { useMemo } from "react";
import { DEFAULT_CLOUD_SUGGESTIONS_CONFIG } from "../lib/cloud-suggestions/config";
import { useCloudSuggestionsStore } from "../lib/cloud-suggestions/store";
import { strainOf } from "../lib/cloud-suggestions/strain";
import type { OrchestratorPlaces } from "../lib/orchestrator-places";
import { type AutoChoice, autoChoice, cloudFull, placeOf, type RunsOn, RUNS_ON_CLOUD, RUNS_ON_COMPUTER } from "../lib/runs-on";
import { CLOUD_PROJECT_KIND, isProjectBotWorkspace, type WorkspaceSummary } from "../types/workspace";
import { useCloudBilling } from "./useCloudBilling";
import { useCloudGate } from "./useCloudGate";
import { useOrchestratorPlaces, useProjectComputers } from "./useOrchestratorPlaces";
import { useSavedRemoteHosts } from "./useSavedRemoteHosts";
import { useRemoteWorkspaces, useWorkspaceQuery } from "./useWorkspaceQuery";

const NO_PROJECTS: readonly WorkspaceSummary[] = [];

/** One place new work can run. */
export type RunsOnOption = {
	/** `computer`, `cloud`, or a remote host's id. */
	id: RunsOn;
	kind: "computer" | "cloud" | "host";
	/** A remote host's own name; the others are named in the reader's language. */
	name?: string;
	offline?: boolean;
	/** The orchestrator's project there; absent in Cloud until the first work goes there. */
	project?: WorkspaceSummary;
};

export type RunsOnChoices = {
	places: OrchestratorPlaces;
	home: WorkspaceSummary;
	options: RunsOnOption[];
	/** The orchestrator's own setting; "" is Auto. */
	setting: RunsOn;
	auto: AutoChoice;
	/** Why Cloud can't take one more worker now. */
	full: ReturnType<typeof cloudFull>;
	/** The same, from the plan read again. */
	stillFull: () => Promise<ReturnType<typeof cloudFull>>;
};

/**
 * Where new work of a project can run, for an orchestrator whose work may run
 * in several places; undefined for every other project, which keeps the pickers
 * it has.
 */
export function useRunsOn(projectId: string, hostId?: string): RunsOnChoices | undefined {
	const enabled = useProjectComputers();
	const local = useWorkspaceQuery({ enabled, subscribed: enabled }).data ?? NO_PROJECTS;
	const remote = useRemoteWorkspaces({ enabled: false, subscribed: enabled }).data ?? NO_PROJECTS;
	const places = useOrchestratorPlaces(local, remote);
	const hosts = useSavedRemoteHosts();
	const { cloudEnabled } = useCloudGate(enabled);
	const { data: billing, refetch: readBilling } = useCloudBilling();
	const signals = useCloudSuggestionsStore((state) => state.signals);
	const project = (hostId ? remote.filter((item) => item.hostId === hostId) : local).find((item) => item.id === projectId);
	return useMemo(() => {
		if (!enabled || !project || !isProjectBotWorkspace(project) || project.shared) return undefined;
		const home = places.homeOf(project);
		const all = places.placesOf(project);
		const computer = all.find((place) => placeOf(place) === RUNS_ON_COMPUTER);
		const cloud = all.find((place) => place.kind === CLOUD_PROJECT_KIND);
		const options: RunsOnOption[] = [];
		if (computer) options.push({ id: RUNS_ON_COMPUTER, kind: "computer", project: computer });
		if (cloud || (computer && cloudEnabled)) options.push({ id: RUNS_ON_CLOUD, kind: "cloud", ...(cloud ? { project: cloud } : {}) });
		for (const host of hosts) {
			const there = all.find((place) => place.hostId === host.hostId) ?? sameRepository(remote, host.hostId, computer);
			// A host that is offline and never seen with this project is no place for it.
			if (there) options.push({ id: host.hostId, kind: "host", name: host.label, offline: host.status !== "connected", project: there });
		}
		const full = cloudFull(billing);
		const setting = home.identity?.workersRunOn ?? "";
		return {
			places,
			home,
			options,
			// A host that was removed, or no longer has the project, leaves the choice to Auto.
			setting: options.some((option) => option.id === setting) ? setting : "",
			auto: autoChoice({
				home: placeOf(home),
				onComputer: Boolean(computer),
				inCloud: Boolean(cloud),
				busy: strainOf(signals, signals.config ?? DEFAULT_CLOUD_SUGGESTIONS_CONFIG).strained,
				full: Boolean(full),
			}),
			full,
			stillFull: async () => {
				const read = await readBilling();
				return read.isSuccess ? cloudFull(read.data) : full;
			},
		};
	}, [readBilling, billing, cloudEnabled, enabled, hosts, places, project, remote, signals]);
}

/** A remote host's project of the same repository, which the person may pick by name; it stays its own orchestrator. */
function sameRepository(remote: readonly WorkspaceSummary[], hostId: string, project: WorkspaceSummary | undefined): WorkspaceSummary | undefined {
	const keys = [project?.repoKey, project?.currentRepoKey].filter(Boolean);
	if (!keys.length) return undefined;
	return remote.find((item) => item.hostId === hostId && (keys.includes(item.repoKey) || keys.includes(item.currentRepoKey)));
}
