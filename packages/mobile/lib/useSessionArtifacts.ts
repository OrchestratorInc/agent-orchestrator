import { useFocusEffect } from "expo-router";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { isAppActive } from "./appStatePoll";
import { accessLost, activeGallery, beginFrameList, clearAccess, forgetFrames, retainFrameList } from "./artifactFrames";
import type { SessionArtifact } from "./artifacts";
import type { ArtifactsBackend } from "./artifactsBackend";
import { userFacingError } from "./connectionError";
import { useApp } from "./store";

type Fetched = { backend: ArtifactsBackend; sessionId: string; artifacts: SessionArtifact[] };

/** How often a session the board does not poll is read again while its screen is up. */
const UNLISTED_POLL_MS = 10_000;

/**
 * One session's artifacts, newest first. The board's poll keeps a listed
 * session's row current; the session is also read directly, for one the board
 * does not list (an orchestrator) and so a pull-to-refresh answers at once.
 * For a session the board does not list, the direct read runs again when the
 * screen comes back into focus (after a restore, say) and every few seconds
 * while it is up, so a rewrite shows. A deleted file leaves the list
 * immediately rather than at the next poll. A machine's links show only once
 * verified against the person's Cloud list (backend.verifyLinks), whichever
 * read the list came from; until then a file shows none.
 */
export function useSessionArtifacts(sessionId: string, backend: ArtifactsBackend | null) {
	const { sessions, refresh } = useApp();
	const listed = backend?.cloud ? undefined : sessions.find((session) => session.id === sessionId)?.artifacts;
	const [fetched, setFetched] = useState<Fetched | null>(null);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string>();
	// Paths deleted from here, hidden until the list they were read from is
	// replaced by a newer one (which no longer has them).
	const [removed, setRemoved] = useState<{ base: SessionArtifact[] | undefined; paths: string[] } | null>(null);
	const [verified, setVerified] = useState<{ base: SessionArtifact[]; files: SessionArtifact[] } | null>(null);
	// Bumped on each return to the screen, so a link published meanwhile shows.
	const [verifyTick, setVerifyTick] = useState(0);
	const current = useRef({ backend, sessionId });
	current.current = { backend, sessionId };

	const pending = useRef<AbortController | null>(null);
	const load = useCallback(async () => {
		if (!backend || !sessionId) return false;
		setError(undefined);
		pending.current?.abort();
		const request = new AbortController();
		pending.current = request;
		let list = beginFrameList(backend, sessionId);
		request.signal.addEventListener("abort", () => list.cancel());
		const same = () => pending.current === request && current.current.sessionId === sessionId && current.current.backend === backend;
		try {
			for (let attempt = 0; attempt < 2; attempt++) {
				if (attempt) list = beginFrameList(backend, sessionId);
				const artifacts = await backend.list(sessionId, request.signal).catch((cause: unknown) => {
					if (list.current()) throw cause;
				});
				if (!same()) return false;
				if (artifacts && list.current()) {
					if (!isListed.current) list.accept(artifacts);
					setFetched({ backend, sessionId, artifacts });
					return true;
				}
				if (isListed.current || !list.overtaken()) return false;
				const currentFiles = list.currentFiles();
				if (currentFiles) {
					setFetched({ backend, sessionId, artifacts: currentFiles });
					return true;
				}
			}
		} catch (cause) {
			if (!same() || !list.current()) return false;
			if (accessLost(cause)) {
				setFetched(null);
				clearAccess(backend, sessionId);
			}
			setError(userFacingError(cause));
		} finally {
			list.cancel();
			if (same()) { pending.current = null; setLoading(false); }
		}
		return false;
	}, [backend, sessionId]);

	useEffect(() => {
		setLoading(true);
		setFetched((prior) => prior?.backend === backend && prior.sessionId === sessionId ? prior : null);
		void load();
	}, [backend, load, sessionId]);

	const isListed = useRef(false);
	isListed.current = listed !== undefined;
	const focusedBefore = useRef(false);
	useFocusEffect(useCallback(() => {
		// The first focus is the mount, which already read the session; the
		// board's poll keeps a listed session current.
		if (focusedBefore.current) {
			if (!pending.current && !isListed.current) void load();
			setVerifyTick((tick) => tick + 1);
		}
		focusedBefore.current = true;
		const timer = setInterval(() => { if (!pending.current && !isListed.current && isAppActive()) void load(); }, UNLISTED_POLL_MS);
		return () => clearInterval(timer);
	}, [load]));

	const reload = useCallback(async () => {
		setLoading(true);
		await Promise.all([load(), refresh().catch(() => {})]);
	}, [load, refresh]);

	const base = listed ?? (fetched?.sessionId === sessionId && fetched.backend === backend ? fetched.artifacts
		: backend ? activeGallery(backend, sessionId) : undefined);

	useEffect(() => {
		const verify = backend?.verifyLinks;
		if (!base || !verify) return;
		let live = true;
		void verify(sessionId, base).then((files) => { if (live) setVerified({ base, files }); }).catch(() => undefined);
		return () => { live = false; };
	}, [backend, base, sessionId, verifyTick]);

	// Kept while the list and the deleted paths are unchanged, so a screen's
	// callbacks and memoized rows built on it keep their identity between renders.
	const artifacts = useMemo(() => {
		const shown = backend?.verifyLinks && verified && verified.base === base ? verified.files : base;
		const hidden = removed && removed.base === base ? removed.paths : [];
		return hidden.length > 0 ? shown?.filter((artifact) => !hidden.includes(artifact.path)) : shown;
	}, [backend, base, removed, verified]);

	useLayoutEffect(() => {
		const release = backend && sessionId ? retainFrameList(backend, sessionId) : undefined;
		return () => {
			pending.current?.abort();
			pending.current = null;
			if (backend) forgetFrames((file) => file.backend === backend && file.sessionId === sessionId);
			release?.();
		};
	}, [backend, sessionId]);

	useLayoutEffect(() => {
		if (listed && backend) beginFrameList(backend, sessionId).accept(listed);
	}, [listed, backend, sessionId]);

	const markDeleted = useCallback((path: string) => {
		setRemoved((previous) => ({ base, paths: [...(previous && previous.base === base ? previous.paths : []), path] }));
	}, [base]);

	return {
		/** Undefined until the first answer. */
		artifacts,
		loading: loading && !artifacts,
		error: artifacts ? undefined : error,
		relist: load,
		reload,
		markDeleted,
	};
}
