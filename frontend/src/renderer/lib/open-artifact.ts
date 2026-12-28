const openArtifactPaths = new Map<string, string>();

/** The file a session's Artifacts panel shows now, if any. */
export const openArtifactPath = (uiKey: string): string | undefined => openArtifactPaths.get(uiKey);

/** Records the file a session's Artifacts panel shows, until the returned call. */
export function trackOpenArtifact(uiKey: string, path: string): () => void {
	openArtifactPaths.set(uiKey, path);
	return () => void openArtifactPaths.delete(uiKey);
}
