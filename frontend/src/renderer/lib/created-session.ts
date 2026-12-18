import type { QueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import {
	standaloneWorkspace,
	toLocalWorkspaceSession,
	toWorkspaceSession,
	workspaceQueryKeyForHost,
} from "../hooks/useWorkspaceQuery";
import { STANDALONE_WORKSPACE_ID, type WorkspaceSummary } from "../types/workspace";
import { apiClient } from "./api-client";
import { clientForHost } from "./host-clients";

type SessionView = components["schemas"]["ControllersSessionView"];

const SINGLE_READ_DEADLINE_MS = 1_000;

const remoteSessionsKey = (hostId: string) => [...workspaceQueryKeyForHost(hostId), "sessions"];

export async function publishCreatedSession(
	queryClient: QueryClient,
	sessionId: string,
	hostId?: string,
	session?: SessionView,
): Promise<void> {
	try {
		const created = session ?? (await (hostId ? clientForHost(hostId) : apiClient).GET("/api/v1/sessions/{sessionId}", {
			params: { path: { sessionId } },
			signal: AbortSignal.timeout(SINGLE_READ_DEADLINE_MS),
		})).data?.session;
		if (!created) return;
		const queryKey = hostId ? remoteSessionsKey(hostId) : workspaceQueryKeyForHost();
		if (!queryClient.getQueryData(queryKey)) return;
		// A list read already in flight may predate the session and would drop it again.
		await queryClient.cancelQueries({ queryKey });
		if (hostId) {
			queryClient.setQueryData<SessionView[]>(queryKey, (current) =>
				current && [created, ...current.filter((item) => item.id !== created.id)],
			);
			return;
		}
		queryClient.setQueryData<WorkspaceSummary[]>(queryKey, (current) => {
			if (!current) return current;
			const workspaceId = created.projectId || STANDALONE_WORKSPACE_ID;
			const workspaces = !created.projectId && !current.some((workspace) => workspace.id === STANDALONE_WORKSPACE_ID)
				? [...current, standaloneWorkspace([])]
				: current;
			return workspaces.map((workspace) => {
				if (workspace.id !== workspaceId) return workspace;
				const row = created.projectId
					? toWorkspaceSession(created, workspace)
					: toLocalWorkspaceSession(created, workspace.id, workspace.name);
				return { ...workspace, sessions: [row, ...workspace.sessions.filter((item) => item.id !== created.id)] };
			});
		});
	} catch {
		return;
	}
}

export async function refreshAfterCreate(queryClient: QueryClient, sessionId: string, hostId?: string): Promise<void> {
	const viewList = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId));
	const viewListed = viewList?.some((workspace) => workspace.sessions.some((session) => session.id === sessionId));
	const listed = hostId
		? queryClient.getQueryData<SessionView[]>(remoteSessionsKey(hostId))?.some((session) => session.id === sessionId) &&
			(!viewList || viewListed)
		: viewListed;
	const refreshed = queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
	if (!listed) await refreshed;
}
