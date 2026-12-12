// Open requests are numbered across the app's life, not per mounted view: the
// Artifacts view remembers the last one it acted on per session, and a remote
// host's session view, like a bot's page, mounts afresh for each session.
let artifactRequestSeq = 0;

export function nextArtifactRequestKey(): number {
	artifactRequestSeq += 1;
	return artifactRequestSeq;
}
