import { MAX_ARTIFACT_TEXT_BYTES, type ArtifactRow } from "./artifacts";
import { LOCAL_HOST } from "./hosts";
import { isMarkdownFilePath, isMarkdownPreviewPath } from "./markdown-frontmatter";

/** "document" is a file the viewer edits here, "reading" one it only shows. */
export type ArtifactView = "document" | "reading";

/** The view a Markdown file has with More Artifacts on, which its cards then draw too. */
export function artifactView(row: ArtifactRow): ArtifactView | undefined {
	if (row.kind !== "markdown" && !isMarkdownPreviewPath(row.path)) return undefined;
	const local = !row.cloud && (!row.hostId || row.hostId === LOCAL_HOST);
	return local && isMarkdownFilePath(row.path) && (row.size ?? 0) <= MAX_ARTIFACT_TEXT_BYTES ? "document" : "reading";
}
