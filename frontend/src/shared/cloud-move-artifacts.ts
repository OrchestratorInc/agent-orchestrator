/** The artifact files of a session that moves to or from Orchestrator Cloud. */

export interface MoveArtifactFile {
	/** Relative to the session's artifact folder, with / between folders. */
	path: string;
	size: number;
	modifiedAt?: string;
	registered?: boolean;
	/** A file from outside the session's worktree, read from this absolute path; path is under local-files/. */
	localPath?: string;
}

export interface CloudMoveArtifactFile extends MoveArtifactFile {
	sha256: string;
}

/** A file that did not move, and why; the source still has it. */
export interface MoveArtifactLeft {
	path: string;
	size: number;
	reason: string;
}

interface MoveArtifactsTransfer {
	/** Names the transfer for its progress and cancel. */
	requestId: string;
	baseUrl: string;
	orgId: string;
	/** The Orchestrator Cloud account that moves the session; another account's sign-in is never used. */
	account: string;
}

export interface MoveArtifactsUpload extends MoveArtifactsTransfer {
	/** The session on this computer. */
	sessionId: string;
	/** Kept across tries, so a retry uploads only what is missing. */
	importId: string;
	files: MoveArtifactFile[];
}

export interface MoveArtifactsUploaded {
	/** What createSession names the files by; absent when none moved. */
	importId?: string;
	left: MoveArtifactLeft[];
}

export interface MoveArtifactsDownload extends MoveArtifactsTransfer {
	/** The session in Orchestrator Cloud. */
	sessionId: string;
	/** The move's id, under which the import on this computer finds the files. */
	moveId: string;
	files: CloudMoveArtifactFile[];
}

export interface MoveArtifactsDownloaded {
	files: { path: string; registered: boolean }[];
	left: MoveArtifactLeft[];
}

export interface MoveArtifactsProgress {
	requestId: string;
	doneBytes: number;
	totalBytes: number;
}
