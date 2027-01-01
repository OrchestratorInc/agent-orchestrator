import { isBoardPath } from "../../../../packages/shared/artifacts/artifact-names";
import { MAX_ARTIFACT_SOURCE_BYTES, MAX_ARTIFACT_TEXT_BYTES, type ArtifactRow } from "./artifacts";
import { LOCAL_HOST } from "./hosts";
import { isMarkdownFilePath, isMarkdownPreviewPath } from "./markdown-frontmatter";
import { isSheetPath } from "./sheet-file";
import { isSlideDeckPath } from "./slide-deck";

/** "document" is a file the viewer edits here, "reading" one it only shows. */
export type ArtifactView = "board" | "document" | "reading" | "sheet" | "slides";

/** The view of its own a file has with More Artifacts on, which its cards then draw too. */
export function artifactView(row: ArtifactRow): ArtifactView | undefined {
	const local = !row.cloud && (!row.hostId || row.hostId === LOCAL_HOST);
	if (row.kind === "markdown" || isMarkdownPreviewPath(row.path)) return local && isMarkdownFilePath(row.path) && (row.size ?? 0) <= MAX_ARTIFACT_TEXT_BYTES ? "document" : "reading";
	if (!local || row.kind !== "html" || (row.size ?? 0) > MAX_ARTIFACT_SOURCE_BYTES) return undefined;
	return isSlideDeckPath(row.path) ? "slides" : isSheetPath(row.path) ? "sheet" : isBoardPath(row.path) ? "board" : undefined;
}
