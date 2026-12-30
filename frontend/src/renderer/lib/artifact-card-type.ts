import { isInlineArtifactUrl } from "../../shared/agent-page-url";
import type { ArtifactRow } from "./artifacts";
import { LOCAL_HOST } from "./hosts";
import { isSlideDeckPath } from "./slide-deck";

/** The viewers of the More Artifacts preview that a card draws small. */
export type ArtifactCardType = "slides";

/** Which of them opens the artifact, if any: Cloud and other hosts' files open as the pages they are. */
export function artifactCardType(row: ArtifactRow, moreArtifacts: boolean): ArtifactCardType | undefined {
	if (!moreArtifacts || row.cloud || row.shared || (row.hostId && row.hostId !== LOCAL_HOST)) return undefined;
	if (row.kind === "html" && isSlideDeckPath(row.path) && row.inlineUrl && isInlineArtifactUrl(row.inlineUrl)) return "slides";
	return undefined;
}
