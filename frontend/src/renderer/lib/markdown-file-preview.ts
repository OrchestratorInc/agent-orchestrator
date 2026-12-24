import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { resolveSessionWorkspacePath } from "../hooks/useSessionWorkspaceFiles";
import { splitWorkspaceRepositoryPath } from "./cloud-cp";
import { clientForSessionHost } from "./host-clients";
import { cloudHostOrg } from "./hosts";
import { isMarkdownFilePath, stripMarkdownPreviewAnchor } from "./markdown-frontmatter";
import { isAbsoluteFileReference } from "./workspace-file-path";

/** File identity already used to open a Markdown link. External URLs are not a source. */
export type MarkdownFilePreviewSource = { sessionId: string; hostId?: string };

function hasParentTraversal(path: string): boolean {
	return path.split(/[\\/]/).includes("..");
}

export async function loadMarkdownPreviewText(source: MarkdownFilePreviewSource, rawPath: string, signal?: AbortSignal): Promise<string> {
	const path = stripMarkdownPreviewAnchor(rawPath);
	if (!isMarkdownFilePath(path)) throw new AoError("MARKDOWN_PREVIEW_LOAD_FAILED", "Unable to load this file.");
	// An absolute path is only a workspace file if the daemon says so; clicking
	// the link resolves it the same way before opening.
	let workspacePath = path;
	if (isAbsoluteFileReference(path)) {
		const resolved = await resolveSessionWorkspacePath(source.sessionId, path, source.hostId);
		if (resolved?.kind !== "workspace") throw new AoError("MARKDOWN_PREVIEW_LOAD_FAILED", "Unable to load this file.");
		workspacePath = resolved.path;
	}
	// A Cloud session addresses a sibling repository as ../<repository>/<path>.
	if (hasParentTraversal(cloudHostOrg(source.hostId) ? splitWorkspaceRepositoryPath(workspacePath).path : workspacePath)) throw new AoError("MARKDOWN_PREVIEW_LOAD_FAILED", "Unable to load this file.");
	const { data, error } = await clientForSessionHost(source.hostId).GET("/api/v1/sessions/{sessionId}/workspace/file", {
		params: { path: { sessionId: source.sessionId }, query: { path: workspacePath } },
		signal,
	});
	if (error || !data || data.binary || data.deleted) throw new AoError("MARKDOWN_PREVIEW_LOAD_FAILED", "Unable to load this file.");
	return data.content ?? "";
}
