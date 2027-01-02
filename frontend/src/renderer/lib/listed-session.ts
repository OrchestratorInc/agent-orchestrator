import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { machineIdQueryOptions } from "../hooks/useHostMove";
import { useRemoteWorkspaces, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { CLOUD_PROJECT_KIND, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { LOCAL_HOST, type HostId } from "./hosts";
import { CLOUD_LINK_HOST, parseWebSessionLink, type SessionLinkTarget } from "./session-links";
import { useShellMaybe } from "./shell-context";

export type ListedSession = { workspace: WorkspaceSummary; session: WorkspaceSession };

/** Where a listed project's sessions run: this computer, a machine's ID, or Cloud. */
export function workspacePlace(workspace: Pick<WorkspaceSummary, "kind" | "hostId">): HostId {
	return workspace.kind === CLOUD_PROJECT_KIND ? CLOUD_LINK_HOST : workspace.hostId ?? LOCAL_HOST;
}

/** The sessions a link names in `workspaces`, only from the machine or Cloud when it names one. A session's own web link names its machine too. */
export function listedSessions(target: SessionLinkTarget, workspaces: readonly WorkspaceSummary[], machineId?: string): ListedSession[] {
	const place = target.hostId && target.hostId === machineId ? LOCAL_HOST : target.hostId;
	return workspaces.flatMap((workspace) => {
		const session = workspace.id === target.projectId ? workspace.sessions.find((candidate) => candidate.id === target.sessionId) : undefined;
		if (!session) return [];
		const there = !place || workspacePlace(workspace) === place || parseWebSessionLink(session.url ?? "")?.hostId === place;
		return there ? [{ workspace, session }] : [];
	});
}

/** Whether to look past the chat's own list: the link names a machine, or that list is read and does not have the session. */
export function linkReachesElsewhere(target: SessionLinkTarget, sourceReady: boolean): boolean {
	return Boolean(target.hostId) || sourceReady;
}

/** Every session list the sidebar keeps fresh: this computer's, each connected machine's and Cloud's. */
export function useEveryWorkspace(): WorkspaceSummary[] {
	const workspaces = useWorkspaceQuery({ enabled: false }).data;
	const remoteWorkspaces = useRemoteWorkspaces({ enabled: false }).data;
	return useMemo(() => [...(workspaces ?? []), ...remoteWorkspaces], [workspaces, remoteWorkspaces]);
}

/** Why a link names no session here: its computer is away, several places have it, the machine it names does not list it, or nothing does. */
export type MissingSession = "unreachable" | "ambiguous" | "notThere" | "notListed";
export type LinkedSessionLookup = { found?: ListedSession; missing: MissingSession; isLoading: boolean; isError: boolean };

/** The session a link names outside its chat's own list. One without a machine finds a session only when a single place has it. */
export function useListedSession({ projectId, sessionId, hostId }: SessionLinkTarget): LinkedSessionLookup {
	const remoteHosts = useShellMaybe()?.remoteHosts;
	const savedHostIds = useMemo(() => remoteHosts?.map((host) => host.hostId), [remoteHosts]);
	const local = useWorkspaceQuery({ enabled: false });
	const remote = useRemoteWorkspaces({ enabled: false, cachedHostIds: savedHostIds });
	const machine = useQuery({ ...machineIdQueryOptions, enabled: Boolean(hostId) && hostId !== CLOUD_LINK_HOST });
	const listed = useMemo(
		() => listedSessions({ projectId, sessionId, hostId }, [...(local.data ?? []), ...remote.data], machine.data),
		[hostId, local.data, machine.data, projectId, remote.data, sessionId],
	);
	const only = hostId || listed.length === 1 ? listed[0] : undefined;
	const remotePlace = only?.workspace.hostId;
	const reachable = !remotePlace || remotePlace === LOCAL_HOST || remote.loadedSessionHostIds.includes(remotePlace);
	// Another machine's first list may hold the same session, so a link without a machine waits for it.
	const waiting = !hostId && remote.pendingHostIds.length > 0;
	if (only && reachable && !waiting) return { found: only, missing: "notListed", isLoading: false, isError: false };
	const hereOrLoaded = hostId === CLOUD_LINK_HOST || (hostId !== undefined && (machine.data === hostId || remote.loadedSessionHostIds.includes(hostId)));
	const missing: MissingSession = listed.length > 1 ? "ambiguous" : only ? "unreachable" : !hostId ? "notListed" : hereOrLoaded ? "notThere" : "unreachable";
	return { missing, ...placeState() };

	function placeState(): { isLoading: boolean; isError: boolean } {
		const { own, shared } = local.cloudSources;
		const cloudPending = own === "pending" || shared === "pending";
		if (!hostId) return { isLoading: waiting || (listed.length === 0 && (local.isLoading || cloudPending)), isError: false };
		if (hostId === CLOUD_LINK_HOST) {
			// Cloud projects are listed only once this computer's own list is.
			if (local.data === undefined && (local.isLoading || local.isError)) return { isLoading: local.isLoading, isError: local.isError };
			return { isLoading: cloudPending, isError: own === "failed" || shared === "failed" };
		}
		if (remote.pendingHostIds.includes(hostId)) return { isLoading: true, isError: false };
		if (remote.failedHostIds.includes(hostId)) return { isLoading: false, isError: true };
		if (remote.loadedSessionHostIds.includes(hostId)) return { isLoading: false, isError: false };
		if (machine.data === hostId) return { isLoading: local.isLoading, isError: local.isError };
		return { isLoading: machine.isLoading, isError: machine.isError };
	}
}
