import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useRef } from "react";
import {
	isEditorId,
	type EditorHandoffState,
	type EditorId,
	type EditorPreferenceState,
	type OpenArtifactInBrowserInput,
	type OpenSessionArtifactsInput,
	type OpenTargetId,
} from "../../shared/editor-handoff";
import { aoBridge } from "../lib/bridge";
import { captureRendererEvent } from "../lib/telemetry";

export const editorHandoffQueryKey = (sessionId: string) => ["editor-handoff", sessionId] as const;
export const editorHandoffQueryRoot = ["editor-handoff"] as const;
export const editorPreferenceQueryKey = ["editor-preference"] as const;

const NEW_SESSION_READINESS_WINDOW_MS = 30_000;
const WORKSPACE_READINESS_RETRY_MS = 500;
const WORKSPACE_READINESS_MAX_RETRIES = 10;
const WORKSPACE_CHECK_RETRY_MS = 5_000;
const WORKSPACE_CHECK_MAX_FAILURES = 3;

type EditorHandoffReadiness = {
	sessionCreatedAt?: string;
	sessionTerminated?: boolean;
};

function shouldAwaitWorkspace({ sessionCreatedAt, sessionTerminated }: EditorHandoffReadiness): boolean {
	if (sessionTerminated || !sessionCreatedAt) return false;
	const createdAt = Date.parse(sessionCreatedAt);
	if (!Number.isFinite(createdAt)) return false;
	const age = Date.now() - createdAt;
	return age >= 0 && age <= NEW_SESSION_READINESS_WINDOW_MS;
}

function waitForWorkspaceRetry(signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal.aborted) {
			reject(signal.reason ?? new DOMException("Workspace readiness check cancelled", "AbortError"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal.reason ?? new DOMException("Workspace readiness check cancelled", "AbortError"));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, WORKSPACE_READINESS_RETRY_MS);
		signal.addEventListener("abort", onAbort, { once: true });
	});
}

// Electron wraps anything an ipcMain handler throws as
// "Error invoking remote method '<channel>': Error: <real message>". That prefix
// is developer noise, and the topbar renders the message verbatim, so strip it
// and surface only what the main process actually said.
const IPC_WRAPPER = /^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/;

export function editorHandoffErrorMessage(error: unknown): string | null {
	if (!(error instanceof Error)) return null;
	const message = error.message.replace(IPC_WRAPPER, "").trim();
	return message || error.message;
}

/** The daemon failed while checking, which says nothing about whether the worktree exists. */
export function workspaceCheckFailed(state: EditorHandoffState | undefined): boolean {
	return state?.workspaceAvailable === false &&
		(state.unavailableCode === "INTERNAL_ERROR" || state.unavailableCode === "SERVICE_UNAVAILABLE");
}

/**
 * One read of a session's open targets. A missing workspace is returned as
 * successful state rather than an exception, so TanStack's retry option cannot
 * recover it: while a new session can still be crossing the daemon/UI
 * readiness boundary, the read waits and asks again, a bounded number of times.
 */
async function readEditorHandoffState(sessionId: string, awaitWorkspace: boolean, signal: AbortSignal): Promise<EditorHandoffState> {
	for (let retries = 0; ; retries += 1) {
		const state = await aoBridge.editorHandoff.getState(sessionId);
		if (state.workspaceAvailable || !awaitWorkspace || retries >= WORKSPACE_READINESS_MAX_RETRIES) return state;
		await waitForWorkspaceRetry(signal);
	}
}

/**
 * Reads a session's open targets before its menu opens, so the menu's first
 * frame already holds its final rows ("Open in" and its apps) instead of a
 * placeholder that swaps once the lookup returns. It is the menu's own read,
 * new-session wait included, so a menu that opens mid-read gets the same
 * answer; cached alike, so repeated hovers inside the stale window cost nothing.
 */
export function prefetchEditorHandoffState(
	queryClient: QueryClient,
	session: { id: string; createdAt?: string; isTerminated?: boolean },
) {
	if (!session.id) return;
	const awaitWorkspace = shouldAwaitWorkspace({ sessionCreatedAt: session.createdAt, sessionTerminated: session.isTerminated });
	const queryKey = editorHandoffQueryKey(session.id);
	void queryClient
		.prefetchQuery({
			queryKey,
			staleTime: 10_000,
			retry: false,
			queryFn: ({ signal }) => readEditorHandoffState(session.id, awaitWorkspace, signal),
		})
		.then(() => {
			// A hover can come well before the menu opens. A missing workspace may
			// appear in between, so leave that answer stale: a menu opening later
			// reads again. A found workspace stays fresh.
			if (queryClient.getQueryData<EditorHandoffState>(queryKey)?.workspaceAvailable === false) {
				void queryClient.invalidateQueries({ queryKey, exact: true, refetchType: "none" });
			}
		});
}

export function useEditorHandoffState(sessionId: string, readiness: EditorHandoffReadiness = {}) {
	const awaitWorkspace = shouldAwaitWorkspace(readiness);
	const failedChecks = useRef(0);
	const queryClient = useQueryClient();
	const query = useQuery<EditorHandoffState>({
		queryKey: editorHandoffQueryKey(sessionId),
		enabled: Boolean(sessionId),
		staleTime: 10_000,
		retry: false,
		refetchInterval: (query) => (workspaceCheckFailed(query.state.data) ? WORKSPACE_CHECK_RETRY_MS : false),
		queryFn: async ({ signal }) => {
			const state = await readEditorHandoffState(sessionId, awaitWorkspace, signal);
			if (!workspaceCheckFailed(state)) {
				failedChecks.current = 0;
				return state;
			}
			// After a few failed checks stop treating it as transient: polling ends and the reason shows.
			failedChecks.current += 1;
			return failedChecks.current < WORKSPACE_CHECK_MAX_FAILURES ? state : { ...state, unavailableCode: undefined };
		},
	});
	return {
		...query,
		async refreshTargets() {
			await queryClient.cancelQueries({ queryKey: editorHandoffQueryKey(sessionId), exact: true });
			const state = await aoBridge.editorHandoff.getState(sessionId, { refreshTerminals: true });
			queryClient.setQueryData(editorHandoffQueryKey(sessionId), state);
		},
	};
}

// Every session's cached state and Settings share the one stored preference.
function cachePreferredEditor(queryClient: QueryClient, preferredEditorId: EditorId) {
	queryClient.setQueriesData<EditorHandoffState>({ queryKey: editorHandoffQueryRoot }, (state) =>
		state ? { ...state, preferredEditorId } : state,
	);
	queryClient.setQueryData<EditorPreferenceState>(editorPreferenceQueryKey, (state) =>
		state ? { ...state, preferredEditorId } : state,
	);
}

/** The installed editors and the stored default, for Settings. */
export function useEditorPreference() {
	return useQuery({
		queryKey: editorPreferenceQueryKey,
		queryFn: () => aoBridge.editorHandoff.getEditors(),
	});
}

export function useSetPreferredEditor() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async (editorId: EditorId) => {
			try {
				return await aoBridge.editorHandoff.setPreferredEditor(editorId);
			} catch (error) {
				throw new Error(editorHandoffErrorMessage(error) ?? String(error));
			}
		},
		onSuccess: (editorId) => cachePreferredEditor(queryClient, editorId),
		// The usual cause is the editor being uninstalled since the list was read.
		onError: () => void queryClient.invalidateQueries({ queryKey: editorPreferenceQueryKey }),
	});
}

export type OpenSessionTargetMutationInput = {
	sessionId: string;
	projectId: string;
	targetId?: OpenTargetId;
};

export function useOpenSessionTarget() {
	const queryClient = useQueryClient();
	return useMutation({
		mutationFn: async ({ sessionId, targetId }: OpenSessionTargetMutationInput) => {
			try {
				return await aoBridge.editorHandoff.open({ sessionId, ...(targetId ? { targetId } : {}) });
			} catch (error) {
				// Normalize here, once, so every consumer of this mutation gets the
				// reason rather than the IPC wrapper. Callers render error.message
				// directly and should not each have to strip it.
				throw new Error(editorHandoffErrorMessage(error) ?? String(error));
			}
		},
		onSuccess: (result, input) => {
			if (result.kind === "editor" && isEditorId(result.id)) cachePreferredEditor(queryClient, result.id);
			void captureRendererEvent("ao.editor.opened", {
				project_id: input.projectId,
				target_kind: result.kind,
				...(result.kind === "editor" ? { editor_id: result.id } : {}),
			});
		},
		onError: (_error, input) => {
			// The usual cause is the worktree going away after the cached state was
			// read (session killed, merged, cleaned up). Refetch so the control
			// disables itself instead of inviting the same failing click again.
			void queryClient.invalidateQueries({ queryKey: editorHandoffQueryKey(input.sessionId) });
			void captureRendererEvent("ao.renderer.open_in_editor_failed", { project_id: input.projectId });
		},
	});
}

/** Opens a session's artifact directory, or reveals one artifact, in the file manager or a terminal. */
export function useOpenSessionArtifacts() {
	return useMutation({
		mutationFn: async (input: OpenSessionArtifactsInput) => {
			try {
				return await aoBridge.editorHandoff.openArtifacts(input);
			} catch (error) {
				throw new Error(editorHandoffErrorMessage(error) ?? String(error));
			}
		},
	});
}

export function useOpenArtifactInBrowser() {
	return useMutation({
		mutationFn: async (input: OpenArtifactInBrowserInput) => {
			try {
				await aoBridge.editorHandoff.openArtifactInBrowser(input);
			} catch (error) {
				throw new Error(editorHandoffErrorMessage(error) ?? String(error));
			}
		},
	});
}

/** Opens a local Word, Excel or PowerPoint artifact in the system's app for it. */
export function useOpenArtifactInDefaultApp() {
	return useMutation({
		mutationFn: async (input: OpenArtifactInBrowserInput) => {
			try {
				await aoBridge.editorHandoff.openArtifactInDefaultApp(input);
			} catch (error) {
				throw new Error(editorHandoffErrorMessage(error) ?? String(error));
			}
		},
	});
}
