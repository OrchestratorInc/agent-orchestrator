import { artifactCardType, type ArtifactCardType } from "../lib/artifact-card-type";
import type { ArtifactRow } from "../lib/artifacts";
import { useMoreArtifacts } from "./useMoreArtifacts";

/** The setting is read only for a file it changes. */
export function useArtifactCardType(row: ArtifactRow): ArtifactCardType | undefined {
	const type = artifactCardType(row, true);
	return useMoreArtifacts(type !== undefined) ? type : undefined;
}
