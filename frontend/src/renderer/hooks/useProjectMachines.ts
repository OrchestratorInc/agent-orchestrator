import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { hostConnectionState, hostStatusText } from "../lib/remote-host-offline";
import { reposOnSeveralHosts, shortHostLabels } from "../lib/repo-hosts";
import type { WorkspaceSummary } from "../types/workspace";
import { useOrchestratorMode } from "./useOrchestratorMode";
import type { RemoteHost } from "./useRemoteHosts";

export type ProjectMachine = { workspace: WorkspaceSummary; label: string; status: string };

export function useProjectMachines(local: readonly WorkspaceSummary[], remote: readonly WorkspaceSummary[], remoteHosts: readonly RemoteHost[]): ProjectMachine[][] {
	const { t } = useTranslation();
	const orchestratorMode = useOrchestratorMode();
	return useMemo(() => {
		if (orchestratorMode === "v2") return [];
		const hostLabels = shortHostLabels(remoteHosts);
		const readable = remoteHosts.flatMap((host) => host.failureReason === "unauthorized" ? [] : remote.filter((workspace) => workspace.hostId === host.hostId));
		return reposOnSeveralHosts(local, readable).map((projects) => projects.map((workspace) => {
			const host = remoteHosts.find((candidate) => candidate.hostId === workspace.hostId);
			const connection = host ? hostConnectionState(host, true) : "connected";
			return {
				workspace,
				label: workspace.hostId ? hostLabels.get(workspace.hostId) ?? workspace.hostId : t("remote.thisComputer"),
				status: connection === "unreachable" ? t("remote.offline") : hostStatusText(connection, "", t),
			};
		}));
	}, [local, orchestratorMode, remote, remoteHosts, t]);
}
