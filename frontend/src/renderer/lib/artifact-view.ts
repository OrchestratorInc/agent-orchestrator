import { MAX_ARTIFACT_TEXT_BYTES, type ArtifactRow } from "./artifacts";
import { LOCAL_HOST } from "./hosts";
import { isMarkdownFilePath } from "./markdown-frontmatter";

export type ArtifactView = "document";

/** The view of its own a local file opens in with More Artifacts on, which its cards then draw too. */
export function artifactView(row: ArtifactRow): ArtifactView | undefined {
	if (row.cloud || (row.hostId && row.hostId !== LOCAL_HOST)) return undefined;
	return isMarkdownFilePath(row.path) && (row.size ?? 0) <= MAX_ARTIFACT_TEXT_BYTES ? "document" : undefined;
}
