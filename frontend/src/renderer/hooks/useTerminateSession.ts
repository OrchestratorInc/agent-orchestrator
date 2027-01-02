import { apiErrorException } from "../lib/api-error-exception";
import { useCallback, useSyncExternalStore } from "react";
import { hashKey, type QueryClient, useMutation, useMutationState, useQueryClient } from "@tanstack/react-query";
import type { TFunction } from "i18next";
import { sessionArchiveDeletedFiles, sessionArtifacts, STANDALONE_WORKSPACE_ID, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { cloudSessionsQueryKey, remoteSessionsQueryKey, workspaceQueryKey, workspaceQueryKeyForHost } from "./useWorkspaceQuery";
import {
	applyTerminatedSession,
	clearOptimisticSessionKill,
	trackOptimisticSessionKill,
} from "./optimistic-session-kills";
import { apiClient } from "../lib/api-client";
import { evictArtifactFramesForSession } from "../lib/artifact-frame-cache";
import { captureRendererEvent } from "../lib/telemetry";
import { createRendererCloudCpClient } from "./useCloudCp";
import { useTranslation } from "react-i18next";
import { settingsQueryKey, type Settings } from "./useSettings";
import type { CloudCpSession } from "../lib/cloud-cp";
import { clientForHost } from "../lib/host-clients";
import { LOCAL_HOST, refKey, sessionUiKey } from "../lib/hosts";
import { recordDirectWorkerInteraction } from "../lib/session-management-telemetry";
import { artifactRenameContext, listArtifactPaths } from "../lib/artifact-note-paths";
import { prepareArchiveUnpublish, warnLinksStillLive } from "../lib/unpublish-artifacts";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { useUiStore } from "../stores/ui-store";

type TerminateSessionOptions = {
	/** Fires synchronously as the kill starts — before the cache drops the row. */
	onOptimistic?: (session: WorkspaceSession) => void;
	/** Fires after a successful kill and its workspace refresh have settled. */
	onSuccess?: (session: WorkspaceSession) => void;
};

export const terminateSessionMutationKey = ["terminate-session"] as const;

/**
 * The session to archive. `deleteArtifacts` asks the daemon, or the control
 * plane for a cloud session, to also delete the session's artifact files; only
 * the archive dialog sets it.
 */
export type TerminateSessionRequest = WorkspaceSession & { deleteArtifacts?: boolean; children?: "reparent" | "archive" };

type TerminateResult = {
	/** Whether the daemon or control plane confirmed it deleted the artifacts. */
	artifactsDeleted: boolean;
	/** Why some of the sessions it started were left as they were, when the daemon says. */
	childrenError?: string;
	/** How many of the deleted artifacts' public links could not be unpublished. */
	linksLive: number;
};

/**
 * Archives the session. With deleteArtifacts, the links of the files it
 * deletes are looked up first and unpublished once the files are confirmed
 * deleted: files the archive keeps keep their links too.
 */
async function terminateSession(queryClient: QueryClient, session: TerminateSessionRequest): Promise<TerminateResult> {
	const baseUrl = session.deleteArtifacts ? queryClient.getQueryData<Settings>(settingsQueryKey)?.cloudControlPlaneUrl ?? "" : "";
	const links = session.deleteArtifacts ? await prepareArchiveUnpublish(baseUrl, session) : undefined;
	const { artifactsDeleted, keptArtifactIds, childrenError } = await archiveSession(queryClient, session);
	evictArtifactFramesForSession(session.id, session.hostId);
	if (artifactsDeleted) pruneDeletedComments(session, keptArtifactIds);
	return { artifactsDeleted, childrenError, linksLive: artifactsDeleted && links ? await links.unpublish(keptArtifactIds) : 0 };
}

/** Deleted files take their comments along; a Cloud session's are kept without a host. */
function pruneDeletedComments(session: WorkspaceSession, keptArtifactIds: readonly string[]) {
	const comments = useArtifactCommentsStore.getState();
	const hostId = session.cloud ? undefined : session.hostId;
	if (!session.artifactDeleteKeepsOtherFiles) {
		comments.pruneSession(session.id, hostId);
		return;
	}
	const listed = listArtifactPaths(sessionArtifacts(session));
	for (const file of sessionArchiveDeletedFiles(session)) {
		if (file.id && keptArtifactIds.includes(file.id)) continue;
		comments.pruneArtifact(session.id, file.path, hostId, file.id, artifactRenameContext(file, listed).pathShared);
	}
}

type ArchiveResult = Omit<TerminateResult, "linksLive"> & {
	/** The counted artifacts the daemon kept, as another file took their path during the delete. */
	keptArtifactIds: readonly string[];
};

/** Resolves to whether the daemon or control plane confirmed it deleted the artifacts, and those it kept. */
async function archiveSession(queryClient: QueryClient, session: TerminateSessionRequest): Promise<ArchiveResult> {
	if (session.cloud) {
		const settings = queryClient.getQueryData<Settings>(settingsQueryKey);
		const baseUrl = settings?.cloudControlPlaneUrl ?? "";
		if (baseUrl === "") throw new Error("The cloud control plane is not configured.");
		const client = createRendererCloudCpClient(baseUrl);
		if (!session.deleteArtifacts) {
			await client.deleteSession(session.cloud.orgId, session.id);
			return { artifactsDeleted: false, keptArtifactIds: [] };
		}
		const deleted = await client.deleteSession(session.cloud.orgId, session.id, { deleteArtifacts: true });
		return { artifactsDeleted: deleted.artifactsDeleted === true, keptArtifactIds: [] };
	}

	const { data, error, response } = await (session.hostId ? clientForHost(session.hostId) : apiClient).POST("/api/v1/sessions/{sessionId}/kill", {
		params: { path: { sessionId: session.id } },
		body: session.deleteArtifacts || session.children
			? { ...(session.deleteArtifacts ? deleteArtifactsBody(session) : {}), ...(session.children ? { children: session.children } : {}) }
			: undefined,
	});
	if (error) {
		const fallback = response ? `Failed to terminate session (${response.status})` : "Failed to terminate session";
		throw apiErrorException(error, fallback);
	}
	return { artifactsDeleted: data?.artifactsDeleted === true, keptArtifactIds: data?.keptArtifactIds ?? [], childrenError: data?.childrenError || undefined };
}

/** Names each counted file by its path and ID, so the daemon deletes nothing when one changed since the dialog. */
function deleteArtifactsBody(session: WorkspaceSession) {
	if (!session.artifactDeleteKeepsOtherFiles) return { deleteArtifacts: true };
	return { deleteArtifactFiles: sessionArchiveDeletedFiles(session).map(({ path, id, deleteToken }) => ({ path, id: id ?? "", deleteToken: deleteToken ?? "" })) };
}

// The merged board recomputes cloud cards from cloudSessionsQueryKey, NOT from
// workspaceQueryKey, so a cloud kill must flip the raw CloudCpSession too or the
// card sits still until the round trip refetches (the "nothing happened, click
// again" symptom). Snapshot every matching cache entry so onError can roll back.
type WorkspaceSnapshot = [readonly unknown[], WorkspaceSummary[] | undefined];
type CloudSnapshot = [readonly unknown[], CloudCpSession[] | undefined];

function markCloudSessionTerminated(sessionId: string) {
	return (session: CloudCpSession): CloudCpSession =>
		session.id === sessionId ? { ...session, isTerminated: true, status: "terminated" } : session;
}

type TerminateMutationContext = {
	workspace: WorkspaceSnapshot | undefined;
	cloud: CloudSnapshot[];
};

type TerminateSessionMutationState = {
	error: unknown;
	session?: WorkspaceSession;
	status: "error" | "idle" | "pending" | "success";
	submittedAt: number;
};

function useTerminateSessionMutations() {
	return useMutationState<TerminateSessionMutationState>({
		filters: { mutationKey: terminateSessionMutationKey },
		select: (mutation) => ({
			error: mutation.state.error,
			session: mutation.state.variables as WorkspaceSession | undefined,
			status: mutation.state.status,
			submittedAt: mutation.state.submittedAt,
		}),
	});
}

function summarizeBySession(mutations: TerminateSessionMutationState[]) {
	const summaries = new Map<
		string,
		{ isPending: boolean; latest: TerminateSessionMutationState; session: WorkspaceSession }
	>();
	for (const mutation of mutations) {
		if (!mutation.session) continue;
		const key = refKey({ host: mutation.session.hostId ?? LOCAL_HOST, id: mutation.session.id });
		const current = summaries.get(key);
		if (!current) {
			summaries.set(key, {
				isPending: mutation.status === "pending",
				latest: mutation,
				session: mutation.session,
			});
			continue;
		}
		current.isPending ||= mutation.status === "pending";
		if (mutation.submittedAt >= current.latest.submittedAt) current.latest = mutation;
	}
	return [...summaries.values()];
}

export function useTerminateSession(options: TerminateSessionOptions = {}) {
	const queryClient = useQueryClient();
	const { t } = useTranslation();
	return useMutation({
		mutationKey: terminateSessionMutationKey,
		mutationFn: async (session: TerminateSessionRequest) => {
			recordDirectWorkerInteraction(session.id, "lifecycle", session.kind, session.hostId);

			return terminateSession(queryClient, session);
		},
		// Navigate and archive the card on the click, not on the round trip: the
		// delete is slow (daemon kill or CP delete + sandbox teardown), and a row
		// that does not move reads as "the click did nothing" — the reason a
		// delete needed two or three taps. Roll every optimistic write back in
		// onError and re-apply it across CDC/refetches while the kill is in flight.
			onMutate: async (session): Promise<TerminateMutationContext> => {
			// Navigate first while the row is still on screen / in closed-over lists.
			options.onOptimistic?.(session);
			// Drop in-flight workspace fetches so they cannot overwrite the optimistic
			// remove with a pre-kill snapshot (CDC + refetchInterval race).
			const queryKey = workspaceQueryKeyForHost(session.hostId);
			await queryClient.cancelQueries({ queryKey });
			const workspace: WorkspaceSnapshot = [
				queryKey,
				queryClient.getQueryData<WorkspaceSummary[]>(queryKey),
			];
			trackOptimisticSessionKill(session.id, session.hostId);
			queryClient.setQueryData<WorkspaceSummary[]>(queryKey, (workspaces) =>
				applyTerminatedSession(workspaces, session.id, session.hostId),
			);
			const cloud: CloudSnapshot[] = [];
			if (session.cloud) {
				await queryClient.cancelQueries({ queryKey: cloudSessionsQueryKey });
				for (const [key, sessions] of queryClient.getQueriesData<CloudCpSession[]>({
					queryKey: cloudSessionsQueryKey,
				})) {
					cloud.push([key, sessions]);
					if (!sessions?.some((s) => s.id === session.id)) continue;
					queryClient.setQueryData<CloudCpSession[]>(key, sessions.map(markCloudSessionTerminated(session.id)));
				}
			}
			return { workspace, cloud };
		},
		onSuccess: async ({ artifactsDeleted, childrenError, linksLive }, session) => {
			useUiStore.getState().resetFilesSelection(sessionUiKey(session.id, session.hostId));
			void captureRendererEvent("ao.sessions.killed", { project_id: session.workspaceId });
			// The archive stands either way. A failed delete, or a host whose daemon
			// predates the option, leaves the files on disk, so say so.
			if (session.deleteArtifacts && !artifactsDeleted) {
				useUiStore.getState().showGlobalToast(t("archive.artifactsNotDeleted"), t("archive.artifactsNotDeletedBody"), "error");
			}
			warnLinksStillLive(t, linksLive);
			// The archive stands; the sessions it started that could not be archived
			// or moved up are still where they were, which the refresh below shows.
			if (childrenError) useUiStore.getState().showGlobalToast(t("archive.childrenNotSettled"), childrenError, "error");
			// Reinforce before refresh; keep the optimistic id until this refetch finishes.
			const queryKey = workspaceQueryKeyForHost(session.hostId);
			queryClient.setQueryData<WorkspaceSummary[]>(queryKey, (workspaces) =>
				applyTerminatedSession(workspaces, session.id, session.hostId),
			);
			await queryClient.invalidateQueries({ queryKey });
			// A cloud kill also lives in the cloud sessions query, which the board
			// merges in separately, so refresh it too.
			if (session.cloud) await queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
			else reportArchiveCleanup(queryClient, session, t);
			options.onSuccess?.(session);
		},
		onError: (_error, session, context) => {
			void captureRendererEvent("ao.sessions.kill_failed", { project_id: session.workspaceId });
			// Restore the pre-mutation snapshots so a failed kill un-archives the card
			// rather than leaving it wrongly terminated.
			clearOptimisticSessionKill(session.id, session.hostId);
			const ctx = context as TerminateMutationContext | undefined;
			if (ctx?.workspace) queryClient.setQueryData(ctx.workspace[0], ctx.workspace[1]);
			for (const [key, sessions] of ctx?.cloud ?? []) queryClient.setQueryData(key, sessions);
			// The daemon may have archived or moved some of the sessions it
			// started before the archive itself failed, which the snapshot predates.
			if (session.children) void queryClient.invalidateQueries({ queryKey: workspaceQueryKeyForHost(session.hostId) });
		},
		onSettled: (_data, error, session) => {
			if (!error) clearOptimisticSessionKill(session.id, session.hostId);
		},
	});
}

type CleanupFacts = Pick<WorkspaceSession, "id" | "isTerminated" | "workspaceCleanup" | "workspaceCleanupReportOnly">;

// `ao session cleanup` and the daemon's background pass record what they find
// on sessions nobody archived; only a cleanup an archive started is the app's
// to report.
function archiveCleanup(session: CleanupFacts | undefined): WorkspaceSession["workspaceCleanup"] {
	return session?.workspaceCleanupReportOnly ? undefined : session?.workspaceCleanup;
}

type WorkspaceCleanupErrorKey = "shell.workspaceCleanupFailed" | "shell.workspaceCleanupDirty";

function workspaceCleanupErrorKey(session: CleanupFacts | undefined): WorkspaceCleanupErrorKey | null {
	const cleanup = archiveCleanup(session);
	if (cleanup === "failed") return "shell.workspaceCleanupFailed";
	if (cleanup === "preserved_dirty") return "shell.workspaceCleanupDirty";
	return null;
}

// Cleanup scripts are untimed and the daemon's retry sweep runs every 10 minutes.
const CLEANUP_REPORT_WINDOW_MS = 30 * 60_000;
const CLEANUP_NOTICE_MS = 10_000;

function showWorkspaceCleanupNotice(session: WorkspaceSession, errorKey: WorkspaceCleanupErrorKey, t: TFunction) {
	useUiStore.getState().showGlobalToast(t(errorKey), session.title, {
		// A kept worktree protects the user's work; only a failed teardown is a failure.
		tone: errorKey === "shell.workspaceCleanupFailed" ? "error" : "info",
		dismissible: true,
		durationMs: CLEANUP_NOTICE_MS,
		dedupeKey: `workspace-cleanup:${sessionUiKey(session.id, session.hostId)}`,
		// Cleanup sweeps by project, and the standalone workspace id is not one the daemon knows.
		...(session.workspaceId !== STANDALONE_WORKSPACE_ID && {
			action: { label: t("settings.project.retryCleanup"), run: () => void retryWorkspaceCleanup(session, t) },
		}),
	});
}

async function retryWorkspaceCleanup(session: WorkspaceSession, t: TFunction) {
	const { showGlobalToast } = useUiStore.getState();
	try {
		const { data, error } = await (session.hostId ? clientForHost(session.hostId) : apiClient).POST("/api/v1/sessions/cleanup", {
			params: { query: { project: session.workspaceId } },
		});
		if (error || !data) throw new Error("cleanup retry refused");
		const skip = data.skipped.find(({ sessionId }) => sessionId === session.id);
		if (skip) {
			showWorkspaceCleanupNotice(session, skip.code === "dirty" ? "shell.workspaceCleanupDirty" : "shell.workspaceCleanupFailed", t);
			return;
		}
		showGlobalToast(t("settings.project.cleanupRetryResult", {
			cleaned: data.cleaned.length + data.alreadyGone.length,
			skipped: data.skipped.length,
		}), undefined, "success");
	} catch {
		showGlobalToast(t("settings.project.cleanupRetryFailed"), undefined, "error");
	}
}

// preserved_dirty and failed are terminal: the daemon keeps them until someone
// retries, so as page chrome they would sit on the project forever. Report the
// outcome once, to the person whose archive produced it. Cleanup outlives the
// kill request, so follow the session in the cache until it settles.
function reportArchiveCleanup(queryClient: QueryClient, session: WorkspaceSession, t: TFunction) {
	// The shell always polls a host's session list; the host-wide key only has
	// data while one of that host's pages is open.
	const queryKey = session.hostId ? remoteSessionsQueryKey(session.hostId) : workspaceQueryKey;
	const rows = (): CleanupFacts[] | undefined => session.hostId
		? queryClient.getQueryData<CleanupFacts[]>(queryKey)
		: queryClient.getQueryData<WorkspaceSummary[]>(queryKey)?.flatMap((workspace) => workspace.sessions);
	const settled = () => {
		const current = rows()?.find(({ id }) => id === session.id);
		if (!current?.isTerminated) return true;
		const cleanup = archiveCleanup(current);
		if (cleanup === undefined || cleanup === "pending") return false;
		const errorKey = workspaceCleanupErrorKey(current);
		// A standalone agent's folder is its only copy of the work and is
		// always kept while it has files, so keeping it is no news; only a
		// failed teardown is reported.
		const keptStandaloneFolder = errorKey === "shell.workspaceCleanupDirty" && session.workspaceId === STANDALONE_WORKSPACE_ID;
		if (errorKey && !keptStandaloneFolder) showWorkspaceCleanupNotice(session, errorKey, t);
		return true;
	};
	if (settled()) return;
	const stop = () => {
		unsubscribe();
		window.clearTimeout(timer);
	};
	const queryHash = hashKey(queryKey);
	const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
		if (event.query.queryHash === queryHash && settled()) stop();
	});
	const timer = window.setTimeout(stop, CLEANUP_REPORT_WINDOW_MS);
}

const noSubscription = () => () => {};

function useCachedWorkspaces(hostId?: string, enabled = true) {
	const queryClient = useQueryClient();
	const subscribe = useCallback((notify: () => void) => queryClient.getQueryCache().subscribe(notify), [queryClient]);
	return useSyncExternalStore(
		enabled ? subscribe : noSubscription,
		() => (enabled ? queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKeyForHost(hostId)) : undefined),
	);
}

/**
 * `enabled` false skips watching the board data (every card watching the whole
 * query cache re-renders on every fetch anywhere); only this session's own
 * archive mutations are then followed.
 */
export function useTerminateSessionState(sessionId: string, hostId?: string, enabled = true) {
	// Observe existing board data; this does not start another network request.
	const data = useCachedWorkspaces(hostId, enabled);
	const session = data?.flatMap((workspace) => workspace.sessions).find((session) => session.id === sessionId);
	const summary = summarizeBySession(useTerminateSessionMutations()).find(({ session }) =>
		session.id === sessionId && session.hostId === hostId);
	return {
		error: !summary?.isPending && summary?.latest.status === "error" && summary.latest.error instanceof Error
			? summary.latest.error.message : null,
		isPending: summary?.isPending === true || archiveCleanup(session) === "pending",
	};
}

export function useProjectTerminateSessionStates(workspaceId: string | undefined, hostId?: string) {
	const data = useCachedWorkspaces(hostId);
	const sessions = data?.find((workspace) => workspace.id === workspaceId)?.sessions ?? [];
	const states = summarizeBySession(useTerminateSessionMutations())
		.filter(({ session }) => session.hostId === hostId && session.workspaceId === workspaceId)
		.sort((a, b) => b.latest.submittedAt - a.latest.submittedAt)
		.map(({ isPending, latest, session }) => ({
			error: !isPending && latest.error instanceof Error ? latest.error.message : null,
			isPending, session, cleanupPending: false,
		}));
	for (const session of sessions) {
		if (archiveCleanup(session) !== "pending") continue;
		const previous = states.findIndex((state) => state.session.id === session.id);
		const state = { error: null, isPending: true, session, cleanupPending: true };
		if (previous < 0) states.push(state);
		else states[previous] = state;
	}
	return states.filter((state) => state.error || state.isPending);
}

export function clearTerminateSessionState(queryClient: QueryClient, sessionId: string, hostId?: string) {
	const mutationCache = queryClient.getMutationCache();
	for (const mutation of mutationCache.findAll({ mutationKey: terminateSessionMutationKey })) {
		const target = mutation.state.variables as WorkspaceSession | undefined;
		if (target?.id === sessionId && target.hostId === hostId && mutation.state.status !== "pending") {
			mutationCache.remove(mutation);
		}
	}
}
