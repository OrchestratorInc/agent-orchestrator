import { useFocusEffect } from "expo-router";
import { useCallback, useRef, useState } from "react";
import { AppState } from "react-native";
import { shouldPoll } from "../appStatePoll";
import { userFacingError } from "../connectionError";
import type { WorkspaceManifest } from "./api";
import type { FilesBackend } from "./backend";

/**
 * The last manifest any Files screen read, so a sheet over it (the changes
 * picker) can count the worktree's scopes without reading a manifest of its
 * own; on a big worktree that is megabytes. One slot, not one per session:
 * only the focused screen polls, so the newest read is the sheet's screen's,
 * and holding every session's would keep megabytes per session for the app's life.
 */
let lastManifest: { key: string; manifest: WorkspaceManifest } | undefined;

export function cachedManifest(backend: Pick<FilesBackend, "key"> | null | undefined, sessionId: string): WorkspaceManifest | null {
	return backend && lastManifest?.key === `${backend.key}|${sessionId}` ? lastManifest.manifest : null;
}

export function rememberManifest(backend: Pick<FilesBackend, "key">, sessionId: string, manifest: WorkspaceManifest): void {
	lastManifest = { key: `${backend.key}|${sessionId}`, manifest };
}

/** How often an open Files screen asks whether the agent changed anything. */
export const WORKSPACE_POLL_MS = 5_000;

/**
 * Polls to wait after 0, 1, 2 and 3 or more 404s in a row (a missing worktree): 5 s, 5 s, 15 s, 30 s.
 * Only a backend that reports session changes backs off; the change reads the worktree at once.
 */
const POLLS_PER_READ = [1, 1, 3, 6];

/** A 404 from the daemon (ApiError) or from Cloud (the CloudError the Cloud backend wraps). */
function notFound(cause: unknown): boolean {
	return [cause, (cause as { cause?: unknown } | null)?.cause].some((error) => (error as { status?: unknown } | null)?.status === 404);
}

export type ManifestState = {
	manifest: WorkspaceManifest | null;
	loading: boolean;
	error?: string;
	refreshing: boolean;
	refresh: () => Promise<void>;
};

/**
 * The session's changed-file manifest, kept fresh while the screen is focused
 * and the app is in front. A poll whose `workspaceVersion` matches what is
 * already shown keeps the old object, so an idle session re-renders nothing.
 */
export function useWorkspaceManifest(backend: FilesBackend | null, sessionId: string, enabled = true): ManifestState {
	const [manifest, setManifest] = useState<WorkspaceManifest | null>(null);
	const [loading, setLoading] = useState(true);
	const [refreshing, setRefreshing] = useState(false);
	const [error, setError] = useState<string>();
	const current = useRef({ backend, sessionId });
	current.current = { backend, sessionId };
	// Polls, focus reloads and pulls overlap; an answer older than the last one
	// applied must not put older files on screen or in the sheet's cache.
	const issued = useRef(0);
	const applied = useRef(0);
	const missing = useRef(0);

	const load = useCallback(async () => {
		if (!backend || !enabled) return;
		const ticket = ++issued.current;
		try {
			const next = await backend.manifest(sessionId);
			if (ticket < applied.current || current.current.backend !== backend || current.current.sessionId !== sessionId) return;
			applied.current = ticket;
			missing.current = 0;
			rememberManifest(backend, sessionId, next);
			setManifest((previous) => previous && previous.workspaceVersion && previous.workspaceVersion === next.workspaceVersion ? previous : next);
			setError(undefined);
		} catch (cause) {
			if (ticket < applied.current || current.current.backend !== backend || current.current.sessionId !== sessionId) return;
			applied.current = ticket;
			missing.current = notFound(cause) ? missing.current + 1 : 0;
			setError(userFacingError(cause, "Couldn't load this session's files."));
		} finally {
			if (ticket === applied.current && current.current.backend === backend && current.current.sessionId === sessionId) setLoading(false);
		}
	}, [backend, enabled, sessionId]);

	useFocusEffect(useCallback(() => {
		// Reads still on their way from before do not count.
		applied.current = issued.current + 1;
		missing.current = 0;
		let waited = 0;
		void load();
		// A missing worktree is read again as soon as the machine reports a change to
		// the session, at most once per WORKSPACE_POLL_MS through a burst of them.
		let lastEventRead = 0;
		let pending: ReturnType<typeof setTimeout> | undefined;
		const unwatch = backend?.watch?.(sessionId, () => {
			if (missing.current === 0 || pending) return;
			pending = setTimeout(() => {
				pending = undefined;
				lastEventRead = Date.now();
				waited = 0;
				void load();
			}, Math.max(0, lastEventRead + WORKSPACE_POLL_MS - Date.now()));
		});
		const timer = setInterval(() => {
			if (!shouldPoll(AppState.currentState) || ++waited < POLLS_PER_READ[backend?.watch ? Math.min(missing.current, 3) : 0]!) return;
			waited = 0;
			void load();
		}, WORKSPACE_POLL_MS);
		return () => { clearInterval(timer); clearTimeout(pending); unwatch?.(); };
	}, [backend, load, sessionId]));

	const refresh = useCallback(async () => {
		setRefreshing(true);
		try { await load(); } finally { setRefreshing(false); }
	}, [load]);

	return { manifest, loading: loading && !manifest, error, refreshing, refresh };
}
