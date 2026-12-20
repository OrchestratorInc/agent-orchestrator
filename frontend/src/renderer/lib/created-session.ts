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

const pendingCorrectiveRefresh = new WeakMap<QueryClient, Set<string>>();

const correctiveRefreshHostKey = (hostId?: string) => hostId ?? "";

const markCorrectiveRefresh = (queryClient: QueryClient, hostId?: string): void => {
	let hosts = pendingCorrectiveRefresh.get(queryClient);
	if (!hosts) {
		hosts = new Set();
		pendingCorrectiveRefresh.set(queryClient, hosts);
	}
	hosts.add(correctiveRefreshHostKey(hostId));
};

const consumeCorrectiveRefresh = (queryClient: QueryClient, hostId?: string): boolean =>
	pendingCorrectiveRefresh.get(queryClient)?.delete(correctiveRefreshHostKey(hostId)) ?? false;

const isMoreProgressedProvisionState = (
	existing: { provisionState?: SessionView["provisionState"] } | undefined,
	incoming: { provisionState?: SessionView["provisionState"] },
): boolean =>
	incoming.provisionState === "provisioning" &&
	(existing?.provisionState === "ready" || existing?.provisionState === "failed");

const existingCachedSession = (
	queryClient: QueryClient,
	queryKey: readonly unknown[],
	created: SessionView,
	hostId?: string,
): { provisionState?: SessionView["provisionState"] } | undefined => {
	if (hostId) {
		return queryClient.getQueryData<SessionView[]>(queryKey)?.find((item) => item.id === created.id);
	}
	const workspaceId = created.projectId || STANDALONE_WORKSPACE_ID;
	return queryClient
		.getQueryData<WorkspaceSummary[]>(queryKey)
		?.find((workspace) => workspace.id === workspaceId)
		?.sessions.find((item) => item.id === created.id);
};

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
		if (isMoreProgressedProvisionState(existingCachedSession(queryClient, queryKey, created, hostId), created)) return;
		const hadInFlightListRead = queryClient.isFetching({ queryKey }) > 0;
		// A list read already in flight may predate the session and would drop it again.
		await queryClient.cancelQueries({ queryKey });
		if (hadInFlightListRead) markCorrectiveRefresh(queryClient, hostId);
		if (hostId) {
			queryClient.setQueryData<SessionView[]>(queryKey, (current) => {
				if (!current) return current;
				if (isMoreProgressedProvisionState(current.find((item) => item.id === created.id), created)) return current;
				return [created, ...current.filter((item) => item.id !== created.id)];
			});
			return;
		}
		queryClient.setQueryData<WorkspaceSummary[]>(queryKey, (current) => {
			if (!current) return current;
			const workspaceId = created.projectId || STANDALONE_WORKSPACE_ID;
			const existingWorkspace = current.find((workspace) => workspace.id === workspaceId);
			if (isMoreProgressedProvisionState(existingWorkspace?.sessions.find((item) => item.id === created.id), created)) {
				return current;
			}
			const workspaces = !created.projectId && !existingWorkspace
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
	const needsCorrectiveRefresh = consumeCorrectiveRefresh(queryClient, hostId);
	const viewList = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId));
	const viewListed = viewList?.some((workspace) => workspace.sessions.some((session) => session.id === sessionId));
	const listed = hostId
		? queryClient.getQueryData<SessionView[]>(remoteSessionsKey(hostId))?.some((session) => session.id === sessionId) &&
			(!viewList || viewListed)
		: viewListed;
	if (listed && !needsCorrectiveRefresh) return;
	const refreshed = queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(hostId) });
	if (!listed) await refreshed;
}
