import { apiErrorException } from "../lib/api-error-exception";
import { type QueryClient, useMutation, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import type { components } from "../../api/schema";
import { appI18n } from "../i18n";
import { useRemoteUnpinStore } from "../stores/remote-unpin-store";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { queueRenameWrite } from "./optimistic-renames";
import { beginOptimisticPin, dropOptimisticPin, hasOptimisticPin, settleOptimisticPin, type SessionPin } from "./optimistic-session-pins";
import { cloudSessionsQueryKey, remoteSessionsQueryKey, workspaceQueryKey, workspaceQueryKeyForHost } from "./useWorkspaceQuery";
import { apiClient, apiErrorMessage } from "../lib/api-client";
import type { CloudCpSession } from "../lib/cloud-cp";
import { createRendererCloudCpClient } from "../lib/cloud-cp/renderer-client";
import { clientForSessionHost } from "../lib/host-clients";
import { isLocal, sessionUiKey } from "../lib/hosts";
import { forgetRemoteUnpin, unpinRemoteSession } from "../lib/remote-session-unpins";
import { settingsQueryKey, type Settings } from "./useSettings";

export const pinSessionMutationKey = ["pin-session"] as const;
export const unpinSessionMutationKey = ["unpin-session"] as const;

type CloudSessionsSnapshot = [readonly unknown[], CloudCpSession[] | undefined][];

// A Cloud pin is the caller's own and lives on the control plane. The board
// and sidebar read Cloud rows from cloudSessionsQueryKey, so the row moves at
// once and moves back if the control plane refuses.
async function setCloudPinned(queryClient: QueryClient, session: WorkspaceSession, pinned: boolean): Promise<void> {
	const baseUrl = queryClient.getQueryData<Settings>(settingsQueryKey)?.cloudControlPlaneUrl ?? "";
	if (!session.cloud || baseUrl === "") throw new Error("The cloud control plane is not configured.");
	await createRendererCloudCpClient(baseUrl).setSessionPinned(session.cloud.orgId, session.id, pinned);
}

async function markCloudPinned(queryClient: QueryClient, session: WorkspaceSession, pinned: boolean): Promise<CloudSessionsSnapshot | undefined> {
	if (!session.cloud) return undefined;
	await queryClient.cancelQueries({ queryKey: cloudSessionsQueryKey });
	const snapshot = queryClient.getQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey });
	const pinnedAt = new Date().toISOString();
	queryClient.setQueriesData<CloudCpSession[]>({ queryKey: cloudSessionsQueryKey }, (current) =>
		current?.map((candidate) => candidate.id === session.id
			? { ...candidate, pinned, pinnedAt: pinned ? candidate.pinnedAt ?? pinnedAt : undefined }
			: candidate));
	return snapshot;
}

function restoreCloudSessions(queryClient: QueryClient, snapshot: CloudSessionsSnapshot | undefined) {
	for (const [key, data] of snapshot ?? []) queryClient.setQueryData(key, data);
}

/** A session another host's daemon owns, as opposed to this computer's or the control plane's. */
function remoteHostOf(session: WorkspaceSession): string | undefined {
	return session.hostId && !isLocal(session.hostId) && !session.cloud ? session.hostId : undefined;
}

function refreshAfterPin(queryClient: QueryClient, session: WorkspaceSession) {
	return queryClient.invalidateQueries({ queryKey: session.cloud ? cloudSessionsQueryKey : workspaceQueryKeyForHost(session.hostId) });
}

type SessionView = components["schemas"]["ControllersSessionView"];
type PinContext = { cloud?: CloudSessionsSnapshot; token?: number };

const pinKey = (session: WorkspaceSession) => sessionUiKey(session.id, session.hostId);

/** Sends one session's pin changes one after another, so the last choice is the one stored. */
function queuePinWrite<T>(session: WorkspaceSession, write: () => Promise<T>): Promise<T> {
	return queueRenameWrite(`pin:${pinKey(session)}`, write);
}

function cachedPin(queryClient: QueryClient, session: WorkspaceSession): SessionPin {
	const hostId = remoteHostOf(session);
	const listed = hostId
		? queryClient.getQueryData<SessionView[]>(remoteSessionsQueryKey(hostId))
		: queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)?.flatMap((workspace) => workspace.sessions);
	const current = listed?.find((candidate) => candidate.id === session.id) ?? session;
	return { isPinned: current.isPinned ?? false, pinnedAt: current.pinnedAt ?? undefined };
}

function writePin(queryClient: QueryClient, session: WorkspaceSession, pin: SessionPin) {
	const hostId = remoteHostOf(session);
	const withPin = <T extends { id: string }>(candidate: T): T => (candidate.id === session.id ? { ...candidate, ...pin } : candidate);
	queryClient.setQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId), (workspaces) =>
		workspaces?.map((workspace) => ({ ...workspace, sessions: workspace.sessions.map(withPin) })));
	if (hostId) queryClient.setQueryData<SessionView[]>(remoteSessionsQueryKey(hostId), (sessions) => sessions?.map(withPin));
	else queryClient.setQueryData<WorkspaceSession>(["session", session.id], (current) => current && withPin(current));
}

function showPin(queryClient: QueryClient, session: WorkspaceSession, isPinned: boolean): PinContext {
	const shown = { isPinned, pinnedAt: isPinned ? new Date().toISOString() : undefined };
	const token = beginOptimisticPin(pinKey(session), cachedPin(queryClient, session), shown);
	writePin(queryClient, session, shown);
	return { token };
}

/** With `stored`, the daemon has the change; without, it failed and the row goes back. */
function settlePin(queryClient: QueryClient, session: WorkspaceSession, token: number, stored?: SessionPin) {
	const pin = settleOptimisticPin(pinKey(session), token, stored);
	if (pin) writePin(queryClient, session, pin);
	void refreshAfterPin(queryClient, session);
}

function undoPin(queryClient: QueryClient, session: WorkspaceSession, context: PinContext | undefined) {
	restoreCloudSessions(queryClient, context?.cloud);
	if (context?.token !== undefined) settlePin(queryClient, session, context.token);
}

/** `mutate` reports a failure in a toast; a `mutateAsync` caller reports its own. */
function useReportedMutate(mutateAsync: (session: WorkspaceSession) => Promise<unknown>, title: "shell.pinSession" | "shell.unpinSession") {
	return useCallback((session: WorkspaceSession) => {
		mutateAsync(session).catch((error: unknown) => {
			if (!hasOptimisticPin(pinKey(session))) useUiStore.getState().showGlobalToast(appI18n.t(title), apiErrorMessage(error), "error");
		});
	}, [mutateAsync, title]);
}

export function usePinSession() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationKey: pinSessionMutationKey,
		mutationFn: async (session: WorkspaceSession): Promise<string | undefined> => {
			if (session.cloud) {
				await setCloudPinned(queryClient, session, true);
				return undefined;
			}
			return queuePinWrite(session, async () => {
				const { data, error, response } = await (session.hostId ? clientForSessionHost(session.hostId) : apiClient).POST("/api/v1/sessions/{sessionId}/pin", {
					params: { path: { sessionId: session.id } },
				});
				if (error) {
					const fallback = response ? `Failed to pin session (${response.status})` : "Failed to pin session";
					throw apiErrorException(error, fallback);
				}
				return data?.session?.pinnedAt ?? undefined;
			});
		},
		onMutate: async (session): Promise<PinContext> => {
			if (session.cloud) return { cloud: await markCloudPinned(queryClient, session, true) };
			const hostId = remoteHostOf(session);
			if (hostId) forgetRemoteUnpin(hostId, session.id);
			return showPin(queryClient, session, true);
		},
		onSuccess: async (pinnedAt, session, { token }) => {
			if (token === undefined) await refreshAfterPin(queryClient, session);
			else settlePin(queryClient, session, token, { isPinned: true, pinnedAt: pinnedAt ?? new Date().toISOString() });
		},
		onError: (error, session, context) => {
			undoPin(queryClient, session, context);
			console.error("Failed to pin session:", error);
		},
	});
	return { ...mutation, mutate: useReportedMutate(mutation.mutateAsync, "shell.pinSession") };
}

/** Tells the host after any pin still on its way there, without making the caller wait for its answer. */
function sendRemoteUnpin(queryClient: QueryClient, hostId: string, session: WorkspaceSession): Promise<void> {
	return new Promise((resolve) => {
		void queuePinWrite(session, async () => {
			const kept = useRemoteUnpinStore.getState().unpins[pinKey(session)];
			// Kept without a time: it replaced a pin whose time on the host was not known yet.
			const pinnedAt = kept && !kept.pinnedAt ? undefined : cachedPin(queryClient, session).pinnedAt;
			const told = hasOptimisticPin(pinKey(session)) ? undefined : unpinRemoteSession(queryClient, hostId, session.id, pinnedAt);
			resolve();
			await told;
		});
	});
}

export function useUnpinSession() {
	const queryClient = useQueryClient();
	const mutation = useMutation({
		mutationKey: unpinSessionMutationKey,
		mutationFn: async (session: WorkspaceSession) => {
			if (session.cloud) return setCloudPinned(queryClient, session, false);
			// Pins are this sidebar's to remove even when the owning host is asleep,
			// offline, or no longer linked: the row loses its pin now and the host
			// is told whenever it answers.
			const hostId = remoteHostOf(session);
			if (hostId) return sendRemoteUnpin(queryClient, hostId, session);
			return queuePinWrite(session, async () => {
				const { error, response } = await (session.hostId ? clientForSessionHost(session.hostId) : apiClient).DELETE("/api/v1/sessions/{sessionId}/pin", {
					params: { path: { sessionId: session.id } },
				});
				if (error) {
					const fallback = response ? `Failed to unpin session (${response.status})` : "Failed to unpin session";
					throw apiErrorException(error, fallback);
				}
			});
		},
		onMutate: async (session): Promise<PinContext> => {
			if (session.cloud) return { cloud: await markCloudPinned(queryClient, session, false) };
			const hostId = remoteHostOf(session);
			if (!hostId) return showPin(queryClient, session, false);
			const before = dropOptimisticPin(pinKey(session));
			if (before) {
				writePin(queryClient, session, before);
				useRemoteUnpinStore.getState().add(hostId, session.id);
			}
			return {};
		},
		onSuccess: async (_data, session, { token }) => {
			if (token !== undefined) settlePin(queryClient, session, token, { isPinned: false, pinnedAt: undefined });
			// A remote unpin refreshes its host itself, once the host has it.
			else if (!remoteHostOf(session)) await refreshAfterPin(queryClient, session);
		},
		onError: (error, session, context) => {
			undoPin(queryClient, session, context);
			console.error("Failed to unpin session:", error);
		},
	});
	return { ...mutation, mutate: useReportedMutate(mutation.mutateAsync, "shell.unpinSession") };
}
