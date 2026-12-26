import { create } from "zustand";
import type { ArtifactIdentity } from "../hooks/useArtifactCommentQueue";
import { artifactCommentsKey } from "./artifact-comments-store";

/** An unsaved edit and the version of the file it started from, so saving over a newer one is refused. */
export type ArtifactDraft = { content: string; fingerprint: string };

// In memory only, like the app's other artifact drafts: a whole file per draft would crowd chat drafts out of localStorage.
export const useArtifactDraftsStore = create<{ drafts: Record<string, ArtifactDraft> }>(() => ({ drafts: {} }));

/** The keys an artifact's draft can be under: its identity, then the paths it had before that was known. */
export function artifactDraftKeys(sessionId: string, path: string, hostId?: string, artifact?: Pick<ArtifactIdentity, "id" | "previousPaths" | "pathShared">): string[] {
	const paths = artifact?.id && artifact.pathShared ? [] : [path, ...(artifact?.previousPaths ?? [])];
	return [
		...(artifact?.id ? [artifactCommentsKey(sessionId, path, hostId, artifact.id)] : []),
		...paths.map((known) => artifactCommentsKey(sessionId, known, hostId)),
	];
}

export function artifactDraft(keys: readonly string[] | undefined, drafts = useArtifactDraftsStore.getState().drafts): ArtifactDraft | undefined {
	const key = keys?.find((candidate) => drafts[candidate]);
	return key === undefined ? undefined : drafts[key];
}

export function keepArtifactDraft(keys: readonly string[], draft: ArtifactDraft) {
	useArtifactDraftsStore.setState(({ drafts }) => ({ drafts: { ...drafts, [keys.find((key) => drafts[key]) ?? keys[0]!]: draft } }));
}

export function discardArtifactDraft(keys: readonly string[]) {
	useArtifactDraftsStore.setState(({ drafts }) => ({ drafts: Object.fromEntries(Object.entries(drafts).filter(([key]) => !keys.includes(key))) }));
}
