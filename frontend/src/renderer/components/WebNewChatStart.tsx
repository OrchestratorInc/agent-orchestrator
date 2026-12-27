import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouter } from "@tanstack/react-router";
import { useEffect, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import { useCloudOffering } from "../hooks/useCloudOffering";
import { useCloudProjectsQuery, useCloudSessionsQuery, useRemoteWorkspaces, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { cloudMeQueryKey, STANDALONE_AGENTS_FEATURE } from "../lib/cloud-offering";
import { savedRemoteHosts, subscribeSavedRemoteHosts } from "../lib/saved-remote-hosts";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_STANDALONE_WORKSPACE_ID, isScratchpadWorkspace, sessionLastMessageTimestamp, STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";
import { EmptyState } from "./EmptyState";
import { Button } from "./ui/button";

function lastActiveAt(workspace: WorkspaceSummary): number {
	return Math.max(0, ...workspace.sessions.map(sessionLastMessageTimestamp));
}

/** The web app has no computer to start a chat on, so a new chat starts in Cloud or in the project used last. */
export function WebNewChatStart({ to }: { to: "/" | "/new" }) {
	const { t } = useTranslation();
	const navigate = useNavigate();
	const router = useRouter();
	const offering = useCloudOffering();
	const cloudWorkspaces = useWorkspaceQuery().data ?? [];
	const queryClient = useQueryClient();
	const machines = useRemoteWorkspaces();
	const machineWorkspaces = machines.data ?? [];
	const savedMachines = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts);
	const connecting = savedMachines.some((host) => host.status === "connecting");
	const readingMachines = savedMachines.some(({ hostId, status }) => status === "connected" && !machines.loadedSessionHostIds.includes(hostId) && !machines.failedHostIds.includes(hostId));
	const listingProjects = useCloudProjectsQuery().isLoading;
	const listingSessions = useCloudSessionsQuery().isLoading;
	const listing = listingProjects || listingSessions || readingMachines;
	const requestCreateProject = useUiStore((state) => state.requestCreateProject);
	const latest = [...cloudWorkspaces, ...machineWorkspaces]
		.filter((workspace) => workspace.id !== STANDALONE_WORKSPACE_ID && !workspace.standaloneAgent && !workspace.shared && !isScratchpadWorkspace(workspace))
		.reduce<WorkspaceSummary | undefined>((best, workspace) => (best && lastActiveAt(best) >= lastActiveAt(workspace) ? best : workspace), undefined);
	const cloudStandalone = offering.ready && Boolean(offering.org) && offering.features.includes(STANDALONE_AGENTS_FEATURE);
	const project = offering.loaded ? (cloudStandalone ? CLOUD_STANDALONE_WORKSPACE_ID : listing ? undefined : latest?.id) : undefined;
	const host = cloudStandalone ? undefined : latest?.hostId;

	useEffect(() => {
		if (project && router.latestLocation.pathname === to) void navigate({ to, search: { project, host }, replace: true });
	}, [host, navigate, project, router, to]);

	if (offering.isError && !offering.loaded) {
		return (
			<div className="flex h-full items-center justify-center p-6">
				<EmptyState
					title={t("webApp.unavailable")}
					actions={<Button onClick={() => void queryClient.invalidateQueries({ queryKey: cloudMeQueryKey })} type="button" variant="primary">{t("notify.retry")}</Button>}
				/>
			</div>
		);
	}
	if (project || !offering.loaded || listing || connecting) return null;
	return (
		<div className="flex h-full items-center justify-center p-6">
			<EmptyState
				scene="board"
				title={t("webApp.startTitle")}
				description={t("webApp.startDescription")}
				actions={<Button onClick={requestCreateProject} type="button" variant="primary">{t("shell.newProject")}</Button>}
			/>
		</div>
	);
}
