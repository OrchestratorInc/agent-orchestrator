import { useEffect, useMemo, useRef } from "react";
import { artifactSnapshotUrl } from "../../shared/artifact-snapshot";
import { artifactSnapshotJob, getSnapshotStatus, hasArtifactPreview, markSnapshotRendered, snapshotThemeKey } from "../lib/artifact-preview";
import { type ArtifactRow, artifactKey, groupArtifactsByProject } from "../lib/artifacts";
import { aoBridge } from "../lib/bridge";
import type { WorkspaceSummary } from "../types/workspace";

/** A file still being written changes again within this long. */
const SETTLED_MS = 2_000;
const NEWEST_FILES = 50;

function renderAhead(row: ArtifactRow): void {
	const job = artifactSnapshotJob(row, snapshotThemeKey(), undefined);
	const url = artifactSnapshotUrl(job);
	void aoBridge.artifactSnapshot.request(job, true).then((ok) => {
		if (ok && getSnapshotStatus(url) === "missing") void markSnapshotRendered(url);
	}, () => undefined);
}

/**
 * Has this computer's newest artifacts drawn for the Artifacts page before anyone opens it. A web
 * page is left out: drawing one runs its code, which happens only once its card is on screen.
 */
export function useSnapshotsAhead(workspaces: readonly WorkspaceSummary[] | undefined): void {
	const rows = useMemo(
		() => groupArtifactsByProject(workspaces ?? []).flatMap((group) => group.rows).filter((row) => !row.cloud && !row.hostId)
			.sort((a, b) => (Date.parse(a.updatedAt) || 0) - (Date.parse(b.updatedAt) || 0)),
		[workspaces],
	);
	const versions = useRef(new Map<string, string>());
	const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

	useEffect(() => {
		const newest = new Set(rows.filter((row) => row.kind !== "html" && hasArtifactPreview(row)).slice(-NEWEST_FILES));
		// Oldest first: main makes the last one asked for first.
		for (const row of rows) {
			const key = artifactKey(row);
			const known = versions.current.get(key);
			if (known === row.updatedAt) continue;
			versions.current.set(key, row.updatedAt);
			if (known !== undefined) void aoBridge.artifactSnapshot.discard({ sessionId: row.sessionId, path: row.path }, row.updatedAt).catch(() => undefined);
			clearTimeout(timers.current.get(key));
			timers.current.delete(key);
			if (newest.has(row)) {
				timers.current.set(key, setTimeout(() => {
					timers.current.delete(key);
					renderAhead(row);
				}, SETTLED_MS));
			}
		}
	}, [rows]);

	useEffect(() => {
		const pending = timers.current;
		const known = versions.current;
		return () => {
			pending.forEach((timer) => clearTimeout(timer));
			pending.clear();
			known.clear();
		};
	}, []);
}
