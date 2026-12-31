/** A session's file as its artifact list names it: where it is now and where it was. */
export type ListedArtifact = { id?: string; path: string; previousPaths?: readonly string[] };

/** Where a session's files are now, and which files were renamed from each earlier path. */
export type ListedArtifactPaths = { paths: ReadonlySet<string>; renamedFrom: ReadonlyMap<string, readonly string[]> };

export function listArtifactPaths(artifacts: readonly ListedArtifact[]): ListedArtifactPaths {
	const renamedFrom = new Map<string, string[]>();
	for (const artifact of artifacts) {
		for (const previous of artifact.id ? artifact.previousPaths ?? [] : []) renamedFrom.set(previous, [...(renamedFrom.get(previous) ?? []), artifact.id!]);
	}
	return { paths: new Set(artifacts.map((artifact) => artifact.path)), renamedFrom };
}

/** A path shared with a file renamed from it keeps its notes in the chat box: neither file takes them. */
export function artifactRenameContext(artifact: ListedArtifact, listed: ListedArtifactPaths): { previousPaths: string[]; pathShared: boolean } {
	const previousPaths = (artifact.previousPaths ?? []).filter((previous) => !listed.paths.has(previous)
		&& (listed.renamedFrom.get(previous) ?? []).every((other) => other === artifact.id));
	const pathShared = (listed.renamedFrom.get(artifact.path) ?? []).some((other) => other !== artifact.id);
	return { previousPaths, pathShared };
}
