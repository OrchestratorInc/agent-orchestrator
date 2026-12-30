import { useMemo } from "react";
import { useMachineId } from "../hooks/useHostMove";
import { useRemoteWorkspaces, useWorkspaceQuery } from "../hooks/useWorkspaceQuery";
import { CLOUD_PROJECT_KIND, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { LOCAL_HOST, type HostId } from "./hosts";
import { CLOUD_LINK_HOST, type SessionLinkTarget } from "./session-links";

export type ListedSession = { workspace: WorkspaceSummary; session: WorkspaceSession };

/** Where a listed project's sessions run: this computer, a machine's ID, or Cloud. */
export function workspacePlace(workspace: Pick<WorkspaceSummary, "kind" | "hostId">): HostId {
	return workspace.kind === CLOUD_PROJECT_KIND ? CLOUD_LINK_HOST : workspace.hostId ?? LOCAL_HOST;
}

/** The session a link names. A link without a machine finds one only when a single place has that session. */
export function findListedSession(target: SessionLinkTarget, workspaces: readonly WorkspaceSummary[], machineId?: string): ListedSession | undefined {
	const place = target.hostId && target.hostId === machineId ? LOCAL_HOST : target.hostId;
	const found = workspaces.flatMap((workspace) => {
		if (workspace.id !== target.projectId || (place && workspacePlace(workspace) !== place)) return [];
		const session = workspace.sessions.find((candidate) => candidate.id === target.sessionId);
		return session ? [{ workspace, session }] : [];
	});
	return place || found.length === 1 ? found[0] : undefined;
}

/** Whether a link can name a session outside its chat's own list. In another machine's chat, one without a machine means that machine. */
export function linkReachesElsewhere(target: SessionLinkTarget, sourceHostId?: string): boolean {
	return Boolean(target.hostId) || !sourceHostId || sourceHostId === LOCAL_HOST;
}

/** Every session list the sidebar keeps fresh: this computer's, each connected machine's and Cloud's. */
export function useEveryWorkspace(): WorkspaceSummary[] {
	const workspaces = useWorkspaceQuery({ enabled: false }).data;
	const remoteWorkspaces = useRemoteWorkspaces({ enabled: false }).data;
	return useMemo(() => [...(workspaces ?? []), ...remoteWorkspaces], [workspaces, remoteWorkspaces]);
}

export function useListedSession(target: SessionLinkTarget): ListedSession | undefined {
	const workspaces = useEveryWorkspace();
	const { projectId, sessionId, hostId } = target;
	const machineId = useMachineId(Boolean(hostId) && hostId !== CLOUD_LINK_HOST);
	return useMemo(() => findListedSession({ projectId, sessionId, hostId }, workspaces, machineId), [hostId, machineId, projectId, sessionId, workspaces]);
}
