import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { useCloudCp } from "../../hooks/useCloudCp";
import { useCloudOrg } from "../../hooks/useCloudOrg";
import { useCachedQueryData } from "../../hooks/useCloudScriptRuns";
import { cachedRemoteProjects, cloudProjectsQueryKey, toCloudWorkspace, workspaceQueryKeyForHost } from "../../hooks/useWorkspaceQuery";
import type { CloudCpProject } from "../../lib/cloud-cp";
import { useConnectedHosts } from "../../hooks/useHostConnection";
import { savedRemoteHosts, subscribeSavedRemoteHosts } from "../../lib/saved-remote-hosts";
import { CLOUD_PROJECT_KIND, toProjectKind, type WorkspaceSummary } from "../../types/workspace";
import { isProjectBotWorkspace } from "../projectbots/ProjectBotsSidebar";
import type { ComposerBot } from "./botMentions";

const NO_BOTS: ComposerBot[] = [];

/** The other orchestrators an orchestrator chat can mention: this computer's, those on the user's connected machines, then those in Cloud. */
export function useComposerBots(projectId: string, enabled: boolean): ComposerBot[] | undefined {
	const select = useCallback(
		(projects: WorkspaceSummary[]) => projects
			.filter((project) => project.id !== projectId && !project.hostId && !project.cloudOrgId && project.kind !== CLOUD_PROJECT_KIND && isProjectBotWorkspace(project))
			.map((project) => ({ id: project.id, name: project.identity!.name, look: project.identity!.color })),
		[projectId],
	);
	const { data = NO_BOTS } = useQuery<WorkspaceSummary[], Error, ComposerBot[]>({
		queryKey: workspaceQueryKeyForHost(undefined),
		enabled: false,
		select,
	});
	const remote = useRemoteBots(enabled);
	const cloud = useCloudBots(enabled);
	const bots = useMemo(() => remote.length + cloud.length > 0 ? [...data, ...remote, ...cloud] : data, [cloud, data, remote]);
	return enabled && bots.length > 0 ? bots : undefined;
}

function useCloudBots(enabled: boolean): ComposerBot[] {
	const { t } = useTranslation();
	const { ready, baseUrl } = useCloudCp(enabled);
	const orgId = useCloudOrg(enabled).org?.id ?? "";
	const projects = useCachedQueryData<CloudCpProject[]>([...cloudProjectsQueryKey, baseUrl, orgId], enabled && ready && orgId !== "");
	const host = t("shell.cloudProjectBadge");
	return useMemo(() => projects?.flatMap((project) => {
		const workspace = toCloudWorkspace(project, [], orgId);
		return workspace.identity && workspace.cloudOrchestratorMode === "v2" && isProjectBotWorkspace(workspace)
			? [{ id: project.id, name: workspace.identity.name, look: workspace.identity.color, host, cloudOrgId: orgId }]
			: [];
	}) ?? NO_BOTS, [host, orgId, projects]);
}

/**
 * Bots on the user's connected machines, from the project lists the sidebar
 * keeps fresh. The list stays the same array until one of those lists or a
 * machine's name changes, so the chat does not redraw with every read.
 */
function useRemoteBots(enabled: boolean): ComposerBot[] {
	const queryClient = useQueryClient();
	const hostIds = useConnectedHosts();
	const hosts = useSyncExternalStore(subscribeSavedRemoteHosts, savedRemoteHosts, savedRemoteHosts);
	const last = useRef<{ lists: unknown[]; hosts: unknown; bots: ComposerBot[] }>({ lists: [], hosts: undefined, bots: NO_BOTS });
	const subscribe = useCallback(
		(onChange: () => void) => enabled ? queryClient.getQueryCache().subscribe(onChange) : () => undefined,
		[enabled, queryClient],
	);
	const read = useCallback(() => {
		if (!enabled || hostIds.length === 0) return NO_BOTS;
		const lists = hostIds.map((hostId) => cachedRemoteProjects(queryClient, hostId));
		const previous = last.current;
		if (previous.hosts === hosts && lists.length === previous.lists.length && lists.every((list, index) => list === previous.lists[index])) return previous.bots;
		const bots = hostIds.flatMap((hostId, index) => {
			const host = hosts.find((saved) => saved.hostId === hostId)?.label || hostId;
			return (lists[index] ?? []).flatMap((project) =>
				project.identity && isProjectBotWorkspace({ identity: project.identity, kind: toProjectKind(project.kind) })
					? [{ id: project.id, name: project.identity.name, look: project.identity.color, hostId, host }]
					: []);
		});
		last.current = { lists, hosts, bots: bots.length > 0 ? bots : NO_BOTS };
		return last.current.bots;
	}, [enabled, hostIds, hosts, queryClient]);
	return useSyncExternalStore(subscribe, read, read);
}
