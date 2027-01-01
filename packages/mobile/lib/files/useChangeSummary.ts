import { useIsFocused } from "expo-router";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ServerConfig } from "../config";
import { holdFilesBackend, useHeldBackend } from "../heldBackend";
import type { WorkspaceManifest } from "./api";
import { daemonFilesBackend, type FilesBackend } from "./backend";

export type ChangeSummary = WorkspaceManifest["summary"];

/**
 * A machine session's totals, read from its daemon. The backend is held for
 * `machine` (see heldBackend), so the pill keeps its totals through an app
 * switch instead of leaving and coming back.
 */
export function useChangeSummary(config: ServerConfig | null, machine: string, sessionId: string, signal: string): ChangeSummary | null {
	const live = useMemo(() => config ? daemonFilesBackend(config) : null, [config]);
	const backend = useHeldBackend(live, machine, holdFilesBackend);
	// The held backend stays the same object when the connection comes back, so
	// nothing else reads the totals again: count each return in the signal, which
	// reads them afresh and keeps the ones shown meanwhile.
	const returns = useRef({ verified: config !== null, count: 0 });
	if (config && !returns.current.verified) returns.current.count += 1;
	returns.current.verified = config !== null;
	return useBackendChangeSummary(backend, sessionId, `${signal}|${returns.current.count}`);
}

/**
 * The session's changed-file totals from git, for the composer's changes pill,
 * from whichever host holds the session (a machine's daemon or Cloud).
 * No timer: it asks when the screen gains focus (coming back from Files, say)
 * and whenever `signal` changes — the caller passes something that moves when a
 * turn reports edits — so an idle conversation costs nothing.
 */
export function useBackendChangeSummary(backend: FilesBackend | null, sessionId: string, signal: string): ChangeSummary | null {
	const focused = useIsFocused();
	const [summary, setSummary] = useState<ChangeSummary | null>(null);
	useEffect(() => { setSummary(null); }, [backend, sessionId]);
	useEffect(() => {
		if (!focused || !backend || !sessionId) return;
		const controller = new AbortController();
		backend.manifest(sessionId, controller.signal)
			.then((manifest) => {
				if (controller.signal.aborted) return;
				setSummary((previous) => previous
					&& previous.files === manifest.summary.files
					&& previous.additions === manifest.summary.additions
					&& previous.deletions === manifest.summary.deletions ? previous : manifest.summary);
			})
			// A failed read keeps the last answer: the pill is a shortcut, not a status.
			.catch(() => {});
		return () => controller.abort();
	}, [focused, backend, sessionId, signal]);
	return summary;
}
