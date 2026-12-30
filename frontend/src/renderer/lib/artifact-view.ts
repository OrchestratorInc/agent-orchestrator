import { MAX_ARTIFACT_SOURCE_BYTES, type ArtifactRow } from "./artifacts";
import { LOCAL_HOST } from "./hosts";
import { isSheetPath } from "./sheet-file";

export type ArtifactView = "sheet";

/** The view of its own a local page opens in with More Artifacts on, which its cards then draw too. */
export function artifactView(row: ArtifactRow): ArtifactView | undefined {
	if (row.kind !== "html" || row.cloud || (row.hostId && row.hostId !== LOCAL_HOST) || (row.size ?? 0) > MAX_ARTIFACT_SOURCE_BYTES) return undefined;
	return isSheetPath(row.path) ? "sheet" : undefined;
}
