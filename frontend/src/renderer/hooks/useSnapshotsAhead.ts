import { useEffect, useMemo, useRef } from "react";
import { artifactSnapshotUrl } from "../../shared/artifact-snapshot";
import { artifactSnapshotJob, getSnapshotStatus, hasArtifactPreview, markSnapshotRendered, snapshotThemeKey } from "../lib/artifact-preview";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { type ArtifactRow, artifactKey, groupArtifactsByProject } from "../lib/artifacts";
import { aoBridge } from "../lib/bridge";
import { isMermaidPath } from "../lib/image-files";
import { isMarkdownPreviewPath } from "../lib/markdown-frontmatter";
import type { WorkspaceSummary } from "../types/workspace";
import { MAX_ARTIFACT_TEXT_BYTES, readBoundedResponseBytes } from "./useSessionWorkspaceFiles";

/** A file still being written changes again within this long. */
const SETTLED_MS = 2_000;
const NEWEST_FILES = 50;

/**
 * An image in Markdown or a diagram may load from the internet, which only opening its page should do.
 * Such a file is drawn once its card is on screen. An address can be written in many ways inside a
 * diagram, so every diagram counts, and so does a file too long to read here.
 */
async function mayLoadFromInternet(row: ArtifactRow): Promise<boolean> {
	if (isMermaidPath(row.path)) return true;
	if (row.kind !== "markdown" && !isMarkdownPreviewPath(row.path)) return false;
	const response = await fetch(artifactContentUrl(row.sessionId, row.path, row.rawUrl) ?? "");
	if (!response.ok) return true;
	const { bytes, truncated } = await readBoundedResponseBytes(response, MAX_ARTIFACT_TEXT_BYTES);
	const text = new TextDecoder().decode(bytes);
	return truncated || /mermaid|&#/i.test(text) || (text.includes("![") && /http|\/\//i.test(text));
}

async function renderAhead(row: ArtifactRow, isCurrent: () => boolean): Promise<void> {
	if (await mayLoadFromInternet(row).catch(() => true) || !isCurrent()) return;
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
	const asked = useRef(new Map<string, string>());
	const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());

	useEffect(() => {
		const newest = new Set(rows.filter((row) => row.kind !== "html" && hasArtifactPreview(row)).slice(-NEWEST_FILES));
		const present = new Set(rows.map(artifactKey));
		const cancel = (key: string) => {
			clearTimeout(timers.current.get(key));
			timers.current.delete(key);
			asked.current.delete(key);
		};
		for (const key of [...asked.current.keys()]) if (!present.has(key)) cancel(key);
		// Oldest first: main makes the last one asked for first.
		for (const row of rows) {
			const key = artifactKey(row);
			const known = versions.current.get(key);
			if (known !== row.updatedAt) {
				versions.current.set(key, row.updatedAt);
				if (known !== undefined) void aoBridge.artifactSnapshot.discard({ sessionId: row.sessionId, path: row.path }, row.updatedAt).catch(() => undefined);
				cancel(key);
			}
			if (!newest.has(row) || asked.current.get(key) === row.updatedAt) continue;
			asked.current.set(key, row.updatedAt);
			timers.current.set(key, setTimeout(() => {
				timers.current.delete(key);
				void renderAhead(row, () => asked.current.get(key) === row.updatedAt);
			}, SETTLED_MS));
		}
	}, [rows]);

	useEffect(() => {
		const pending = timers.current;
		const known = [versions.current, asked.current];
		return () => {
			pending.forEach((timer) => clearTimeout(timer));
			pending.clear();
			for (const map of known) map.clear();
		};
	}, []);
}
