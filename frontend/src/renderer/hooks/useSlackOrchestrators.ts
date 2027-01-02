import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { fetchMobileStatus, heldByAnotherAccount, type MobileStatus, mobileStatusQueryKey } from "../components/settings/ConnectMobileContent";
import { accountHostsQuery } from "../lib/account-hosts-query";
import type { CloudCpSlackBotPlace } from "../lib/cloud-cp";
import { useCloudSession } from "../lib/cloud-session";
import { labelForHost } from "../lib/host-clients";
import { isProjectBotWorkspace, type WorkspaceSummary } from "../types/workspace";
import { useCloudMeUserId } from "./useCloudMeUserId";
import { useOrchestratorMode } from "./useOrchestratorMode";
import { useSettings } from "./useSettings";
import { useRemoteWorkspaces, useWorkspaceQuery } from "./useWorkspaceQuery";

/** The computer an orchestrator runs on, and whether it is linked to the signed-in account: true while that cannot be read, so the control plane decides. */
export type SlackComputer = { label: string; here: boolean; linked: boolean };

/** An orchestrator that can have a Slack bot. place is missing when this computer has no id yet. */
export type SlackOrchestrator = { name: string; place?: CloudCpSlackBotPlace; computer?: SlackComputer };

const REFUSED_POLL_MS = 3_000;

/** Whether this computer's own word is that accountId's listing of it no longer works. An older daemon leaves the fields out. */
const saysUnlinked = (status: MobileStatus, accountId: string) =>
	status.accountLinked === false || status.accountLinkRefused === true || heldByAnotherAccount(status, accountId);

/** The person's own V2 orchestrators, nothing read without an orgId: Cloud ones of the organization, their other machines' and, once it says which computer it is, this one's. */
export function useSlackOrchestrators(orgId: string) {
	const { t } = useTranslation();
	const accountId = useCloudSession().session?.user.id ?? "";
	const { settings } = useSettings();
	const cloudBaseUrl = settings?.cloudControlPlaneUrl ?? "";
	const mode = useOrchestratorMode();
	const meUserId = useCloudMeUserId();
	const local = useWorkspaceQuery();
	const remote = useRemoteWorkspaces();
	const thisComputer = useQuery({
		queryKey: mobileStatusQueryKey,
		queryFn: fetchMobileStatus,
		enabled: Boolean(orgId),
		// A computer linked again counts as refused until its next address publish.
		refetchInterval: ({ state }) => (state.data?.accountLinkRefused ? REFUSED_POLL_MS : false),
	});
	const accountHosts = useQuery({ ...accountHostsQuery(cloudBaseUrl, accountId), enabled: Boolean(orgId && cloudBaseUrl && accountId), refetchOnMount: "always" });

	const hereId = thisComputer.data?.hostId || undefined;
	const computer = (hostId: string | undefined): SlackComputer => {
		const here = hostId === undefined || hostId === hereId;
		const listed = accountHosts.data?.find((host) => host.hostId === (hostId ?? hereId));
		return {
			here,
			linked: (listed !== undefined || accountHosts.data === undefined) && !(here && thisComputer.data && saysUnlinked(thisComputer.data, accountId)),
			label: here ? t("remote.thisComputer") : (hostId && labelForHost(hostId)) || listed?.label || t("settings.slack.unlinkedComputer"),
		};
	};
	const onCloud = (workspace: WorkspaceSummary) => workspace.cloudOrgId !== undefined;
	const onUnknownComputer = (workspace: WorkspaceSummary) => !onCloud(workspace) && workspace.hostId === undefined && !thisComputer.data;
	const offered = (workspace: WorkspaceSummary) => isProjectBotWorkspace(workspace) && (onCloud(workspace)
		? workspace.cloudOrgId === orgId && workspace.cloudOrchestratorMode === "v2" && (workspace.cloudPrivateOrchestrator === true || (meUserId !== undefined && workspace.cloudCreatedByUserId === meUserId))
		: mode === "v2");
	const orchestrators = [...local.data ?? [], ...remote.data].filter((workspace) => offered(workspace) && !onUnknownComputer(workspace)).map((workspace): SlackOrchestrator & { projectId: string; remoteHostId?: string } => {
		const name = workspace.identity?.name ?? workspace.name;
		if (onCloud(workspace)) return { name, projectId: workspace.id, place: { projectId: workspace.id } };
		const hostId = workspace.hostId ?? hereId;
		return {
			name,
			projectId: workspace.id,
			remoteHostId: workspace.hostId,
			computer: computer(workspace.hostId),
			...(hostId ? { place: { projectId: workspace.id, hostId } } : {}),
		};
	});
	return {
		orchestrators,
		computer,
		loading: local.isLoading || thisComputer.isPending || accountHosts.isLoading,
		/** A connected machine has not said yet which orchestrators it has. */
		discovering: remote.pendingHostIds.length > 0,
		/** Orchestrators are missing because this computer could not be read. */
		error: (local.data ? null : local.error) ?? (thisComputer.data ? null : thisComputer.error),
	};
}
