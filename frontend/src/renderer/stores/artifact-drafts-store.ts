import { create } from "zustand";
import type { ArtifactIdentity } from "../hooks/useArtifactCommentQueue";
import { artifactCommentsKey } from "./artifact-comments-store";

/** An unsaved edit, which one it is, and the version of the file it is based on, so saving over a newer one is refused. */
export type ArtifactDraft = { content: string; edit: string; fingerprint: string };

// In memory only, like the app's other artifact drafts: a whole file per draft would crowd chat drafts out of localStorage.
export const useArtifactDraftsStore = create<{ drafts: Record<string, ArtifactDraft> }>(() => ({ drafts: {} }));

/** The keys an artifact's draft can be under: its identity, then the paths it had before that was known. */
export function artifactDraftKeys(sessionId: string, path: string, hostId?: string, artifact?: Pick<ArtifactIdentity, "id" | "previousPaths" | "pathShared">): string[] {
	const paths = [...(artifact?.id && artifact.pathShared ? [] : [path]), ...(artifact?.previousPaths ?? [])];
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
	useArtifactDraftsStore.setState(({ drafts }) => ({ drafts: { ...withoutKeys(drafts, keys), [keys[0]!]: draft } }));
}

/** Moves a draft kept under a path to the artifact's identity once that is known: another file may take the path. */
export function promoteArtifactDraft(keys: readonly string[]) {
	const { drafts } = useArtifactDraftsStore.getState();
	const draft = artifactDraft(keys, drafts);
	if (draft && !drafts[keys[0]!]) keepArtifactDraft(keys, draft);
}

export function discardArtifactDraft(keys: readonly string[]) {
	useArtifactDraftsStore.setState(({ drafts }) => ({ drafts: withoutKeys(drafts, keys) }));
}

/** One save of `file`, and of the edit kept for it if there is one; `order` tells which save began last. */
export type ArtifactDraftSave = { content: string; edit?: string; file: string; order: number };

let savesBegun = 0;
const lastSettled = new Map<string, number>();

export function beginArtifactDraftSave(draft: ArtifactDraft | undefined, content: string, file: string): ArtifactDraftSave {
	return { content, edit: draft?.edit, file, order: ++savesBegun };
}

/**
 * Ends an edit whose text was saved, or moves it onto the saved version when more was typed meanwhile.
 * A reply that comes after a later save's, of this edit or another one of the file, changes nothing: the file has moved on from what it wrote.
 * Found by the edit, not its keys: the draft may have moved to the artifact's identity since the save began.
 */
export function settleArtifactDraftSave(save: ArtifactDraftSave, fingerprint: string): "ended" | "typed-on" | "superseded" {
	const scopes = save.edit === undefined ? [save.file] : [save.edit, save.file];
	if (scopes.some((scope) => (lastSettled.get(scope) ?? 0) > save.order)) return "superseded";
	for (const scope of scopes) lastSettled.set(scope, save.order);
	const { drafts } = useArtifactDraftsStore.getState();
	const key = Object.keys(drafts).find((candidate) => drafts[candidate]!.edit === save.edit);
	if (key === undefined) return "ended";
	const draft = drafts[key]!;
	if (draft.content === save.content) {
		discardArtifactDraft([key]);
		return "ended";
	}
	keepArtifactDraft([key], { ...draft, fingerprint });
	return "typed-on";
}

function withoutKeys(drafts: Record<string, ArtifactDraft>, keys: readonly string[]) {
	return Object.fromEntries(Object.entries(drafts).filter(([key]) => !keys.includes(key)));
}
