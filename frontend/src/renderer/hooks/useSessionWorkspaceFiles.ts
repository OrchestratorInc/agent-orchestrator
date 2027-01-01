import { MAX_ARTIFACT_SOURCE_BYTES, MAX_ARTIFACT_TEXT_BYTES } from "../lib/artifacts";
import { MAX_TEXT_PREVIEW_BYTES } from "../../../../packages/shared/files/file-formats";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { apiErrorException } from "../lib/api-error-exception";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { QueryClient, UseQueryOptions } from "@tanstack/react-query";
import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import type { components } from "../../api/schema";
import type { LocalFileInspectResult } from "../../shared/local-file";
import { appI18n } from "../i18n";
import { apiErrorCode, apiErrorMessage, getApiBaseUrl } from "../lib/api-client";
import { aoBridge } from "../lib/bridge";
import { cloudCpFetch } from "../lib/cloud-cp/renderer-client";
import { CHECKED_OUT_BRANCH, buildReviewTarget, defaultChanges, followsDefaultSelection, isLegacyManifest, workspaceSelectionKey } from "../lib/files-review-selection";
import { clientForSessionHost } from "../lib/host-clients";
import { cloudHostOrg, sessionUiKey } from "../lib/hosts";
import { manifestFailedPolls, manifestPollInterval, manifestPollingStopped } from "../lib/workspace-manifest-poll";
import { fileMediaKind, type FileMediaKind } from "../lib/file-media";
import { artifactContentUrl } from "../lib/artifact-content-url";
import { officeKind } from "../lib/office-files";
import { WORKSPACE_REVIEW_BATCH_SIZE, WORKSPACE_REVIEW_PAGE_SIZE } from "../lib/workspace-review";
import { useUiStore } from "../stores/ui-store";
import {
	getWorkspaceFileConnectionState,
	subscribeWorkspaceFileChanges,
	subscribeWorkspaceFileConnectionState,
	type WorkspaceFileConnectionState,
} from "../lib/workspace-file-events";

export type WorkspaceCompareMode = "base" | "head_fallback";
export type WorkspaceFileSummary = Omit<components["schemas"]["WorkspaceFileSummary"], "editable" | "fileFingerprint"> & {
	editable?: boolean;
	previousPath?: string;
	fileFingerprint?: string;
};
export type WorkspaceCommitSummary = components["schemas"]["WorkspaceCommitSummary"];
export type WorkspaceViewInfo = components["schemas"]["WorkspaceViewResponse"];
export type WorkspaceHistoryResponse = Omit<components["schemas"]["WorkspaceHistoryResponse"], "view"> & {
	/** Absent from an older daemon. */
	view?: WorkspaceViewInfo;
};
export type WorkspaceSummary = components["schemas"]["WorkspaceSummary"];
export type WorkspaceBranches = components["schemas"]["WorkspaceBranchesResponse"];
export type WorkspaceBranch = components["schemas"]["WorkspaceBranchResponse"];
export type WorkspaceCommitConflict = components["schemas"]["WorkspaceCommitConflictResponse"];
export type WorkspaceCommitSelection = Omit<components["schemas"]["WorkspaceCommitSelectionResponse"], "files"> & {
	files: WorkspaceFileSummary[];
};
export type WorkspaceFilesResponse = Omit<components["schemas"]["ListWorkspaceFilesResponse"], "files" | "sections" | "workspaceVersion" | "degraded" | "degradedCode"> & {
	compareMode?: WorkspaceCompareMode;
	files: WorkspaceFileSummary[];
	sections: {
		/** Absent from an older daemon. */
		uncommitted?: WorkspaceFileSummary[];
		committed: WorkspaceFileSummary[];
		staged: WorkspaceFileSummary[];
		unstaged: WorkspaceFileSummary[];
		untracked: WorkspaceFileSummary[];
	};
	workspaceVersion?: string;
	degraded?: boolean;
	degradedCode?: string;
	stale?: boolean;
	refreshing?: boolean;
};
export type WorkspaceFileDetail = Omit<components["schemas"]["WorkspaceFileResponse"], "editable" | "fileFingerprint" | "workspaceVersion"> & {
	/** HTTP validator for streamed artifacts, so an unchanged refetch keeps playing. */
	mediaVersion?: string;
	/** Main-process token URL for a local outside-workspace media file. */
	mediaUrl?: string;
	editable?: boolean;
	previousPath?: string;
	compareMode?: WorkspaceCompareMode;
	fileFingerprint?: string;
	workspaceVersion?: string;
};
export type WorkspaceDiffScope = components["schemas"]["WorkspaceDiffRequest"]["scope"];
export type WorkspaceDiffsResponse = components["schemas"]["WorkspaceDiffsResponse"];
export type WorkspaceFileRevision = components["schemas"]["WorkspaceFileRevisionResponse"];
export type WorkspaceFileSearchResponse = components["schemas"]["WorkspaceFileSearchResponse"];
export type FilesSource =
	| { kind: "workspace" }
 | { kind: "snapshot"; view?: WorkspaceViewParams; commitShas?: readonly string[]; label: string }
	| { kind: "pull_request"; number: number; url: string; label: string; snapshot?: string }
	/** Session or project agent memory file (e.g. Claude Code memory/*.md). */
	| { kind: "memory"; rootId?: string }
	/** Local file outside the session workspace, read read-only through desktop IPC. */
	| { kind: "local" }
	/**
	 * `readOnly` hides the edit action, as for a cloud session's artifacts.
	 * `cloud` fetches rawUrl through the cloud control-plane bridge;
	 * `artifactRoot` is the URL relative links resolve against.
	 */
	| { kind: "artifact"; rawUrl?: string; readOnly?: boolean; /** Takes no new comments, as a file not registered as an artifact. */ noFeedback?: boolean; cloud?: boolean; artifactRoot?: string; onAccessRefused?: () => void; save?: ArtifactSave; savedVersion?: number };

/** Saves an edit of an artifact file somewhere other than the local daemon, as a cloud session's control plane. */
export type ArtifactSave = (input: { path: string; content: string; expectedFileFingerprint: string }) => Promise<{ fileFingerprint: string; size: number }>;

/** The branch the Files review reads. Only the checked-out branch reads the worktree; the others read revisions. */
export type FilesBranchTarget =
	| { kind: "checked_out" }
	/** `tipSha` is the tip the branch list showed when it was picked. */
	| { kind: "branch"; name: string; tipSha?: string }
	| { kind: "pull_request"; number: number; url: string; branch: string; tipSha?: string };
/**
 * The changes the Files review shows. `combined` is the "Changes" scope an
 * older daemon has instead of `uncommitted`. `commits` lists ticked SHAs newest
 * first; none is All commits.
 */
export type FilesChanges =
	| { kind: "uncommitted" | "staged" | "unstaged" | "combined" }
	| { kind: "commits"; shas: readonly string[] };
/** `changes: null` follows the default until the user picks. */
export type FilesSelection = { branch: FilesBranchTarget; changes: FilesChanges | null };
/** Selects another branch or a PR on a read; none reads the worktree. The expected SHAs fence it to what its history listed. */
export type WorkspaceViewParams = {
	branch?: string;
	prNumber?: number;
	sourceUrl?: string;
	expectedTipSha?: string;
	expectedBaseSha?: string;
};
/** What the review pane reads for the picked branch and changes. */
export type ReviewTarget = {
	/** Viewed marks are stored under it, and the pane resets when it changes. */
	key: string;
	branch: FilesBranchTarget;
	changes: FilesChanges;
	scope: WorkspaceDiffScope;
	/** Undefined reads the whole range (or a working scope). */
	commitShas?: readonly string[];
	/** Undefined reads the checked-out branch. */
	view?: WorkspaceViewParams;
	/** The manifest's version, which fences checked-out reads. */
	workspaceVersion?: string;
	/** "" for the worktree's scopes and its whole range; see workspaceSelectionKey. */
	selectionKey: string;
	/** Undefined until known. */
	files?: WorkspaceFileSummary[];
	/** Set when exactly one commit is picked. */
	sha?: string;
	subject?: string;
	/** Historical targets carry their source when opening a file; false until that source is fenced to a tip. */
	openable: boolean;
	source?: FilesSource;
	state: "ready" | "pending" | "error" | "not_combinable";
	conflict?: WorkspaceCommitConflict & { subject?: string };
	error?: Error;
};

/**
 * Answers that describe the workspace rather than a fault: a chat whose
 * worktree is still being made or was removed, a project folder that moved,
 * and a snapshot the review refreshes on its own. The UI shows these as
 * states, so they are not reported as crashes.
 */
const EXPECTED_WORKSPACE_ANSWERS: ReadonlyMap<string, number> = new Map([
	["SESSION_WORKSPACE_NOT_FOUND", 404],
	["PROJECT_FOLDER_MISSING", 404],
	["WORKSPACE_SNAPSHOT_STALE", 409],
]);

/** A failed workspace read that keeps the daemon's error code, for callers that act on it. */
export class WorkspaceRequestError extends Error {
	readonly telemetryCode: string = "WORKSPACE_REQUEST_ERROR";
	/** Read by error reporting, which skips an expected answer. */
	readonly expected: boolean;
	constructor(
		message: string,
		readonly code?: string,
		readonly status?: number,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "WorkspaceRequestError";
		this.expected = code !== undefined && status !== undefined && EXPECTED_WORKSPACE_ANSWERS.get(code) === status;
	}
}

// The cause keeps API ownership: the API client already reported (or chose
// not to report) this response, so the query cache must not report it again.
function workspaceRequestError(error: unknown, response: Response | undefined, fallback: string): WorkspaceRequestError {
	return new WorkspaceRequestError(apiErrorMessage(error, fallback), apiErrorCode(error), response?.status, error === undefined ? undefined : { cause: error });
}

export function workspaceErrorCode(error: unknown): string | undefined {
	return error instanceof WorkspaceRequestError ? error.code : undefined;
}

export function isMissingWorkspaceError(error: unknown): boolean {
	return error instanceof WorkspaceRequestError && error.code === "PROJECT_FOLDER_MISSING" && error.status === 404;
}

/**
 * The session has no worktree on disk: one still being made, or one that was
 * removed. Tree and search reads wrap the daemon's answer as the error's
 * cause instead; the daemon sends this code only with a 404.
 */
export function isWorkspaceNotFoundError(error: unknown): boolean {
	if (error instanceof WorkspaceRequestError) return error.code === "SESSION_WORKSPACE_NOT_FOUND" && error.status === 404;
	const cause: unknown = error instanceof Error ? error.cause : undefined;
	return typeof cause === "object" && cause !== null && (cause as { code?: unknown }).code === "SESSION_WORKSPACE_NOT_FOUND";
}

export function isStaleWorkspaceSnapshotError(error: unknown): boolean {
	return error instanceof WorkspaceRequestError && error.code === "WORKSPACE_SNAPSHOT_STALE" && error.status === 409;
}

const missingWorkspaces = new Map<string, { error: WorkspaceRequestError; expiresAt: number }>();
const MISSING_WORKSPACE_TTL_MS = 60_000;
const workspaceRecoveryEpochs = new Map<string, number>();
const missingWorkspaceKey = (sessionId: string, hostId?: string) => sessionUiKey(sessionId, hostId);

export function workspaceRecoveryEpoch(sessionId: string, hostId?: string): number {
	return workspaceRecoveryEpochs.get(missingWorkspaceKey(sessionId, hostId)) ?? 0;
}

export function clearMissingWorkspace(sessionId: string, hostId?: string): void {
	const key = missingWorkspaceKey(sessionId, hostId);
	missingWorkspaces.delete(key);
	workspaceRecoveryEpochs.set(key, workspaceRecoveryEpoch(sessionId, hostId) + 1);
}

export function knownMissingWorkspace(sessionId: string, hostId?: string): WorkspaceRequestError | undefined {
	const key = missingWorkspaceKey(sessionId, hostId);
	const entry = missingWorkspaces.get(key);
	if (entry && entry.expiresAt <= Date.now()) {
		missingWorkspaces.delete(key);
		return undefined;
	}
	return entry?.error;
}

export function recordWorkspaceResult(sessionId: string, hostId: string | undefined, error: unknown, response: Response | undefined, fallback: string, epoch = workspaceRecoveryEpoch(sessionId, hostId)): WorkspaceRequestError {
	const typed = workspaceRequestError(error, response, fallback);
	if (isMissingWorkspaceError(typed) && epoch === workspaceRecoveryEpoch(sessionId, hostId)) {
		missingWorkspaces.set(missingWorkspaceKey(sessionId, hostId), { error: typed, expiresAt: Date.now() + MISSING_WORKSPACE_TTL_MS });
		if (missingWorkspaces.size > 256) missingWorkspaces.delete(missingWorkspaces.keys().next().value!);
	}
	return typed;
}

/**
 * Retries a failed read up to three times, except a 4xx answer: it comes back
 * the same every time, and the recovery keyed on its code (a moved tip, a gone
 * branch) would wait out the backoff.
 */
export function retryWorkspaceRead(failureCount: number, error: Error): boolean {
	const status = error instanceof WorkspaceRequestError ? error.status : undefined;
	return failureCount < 3 && !(status !== undefined && status >= 400 && status < 500 && status !== 429);
}

export const sessionWorkspaceFilesQueryKey = (sessionId: string, hostId?: string) =>
	hostId ? ["session-workspace-files", hostId, sessionId] as const : ["session-workspace-files", sessionId] as const;
const WORKSPACE_FILES_DEGRADED_REFETCH_MS = 30_000;

async function fetchSessionWorkspaceFiles(sessionId: string, errorMessage: string, hostId?: string, signal?: AbortSignal): Promise<WorkspaceFilesResponse> {
	const missing = knownMissingWorkspace(sessionId, hostId);
	if (missing) throw missing;
	const epoch = workspaceRecoveryEpoch(sessionId, hostId);
	const { data, error, response: httpResponse } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/workspace/manifest", {
		params: { path: { sessionId } },
		signal,
	});
	if (error) throw recordWorkspaceResult(sessionId, hostId, error, httpResponse, errorMessage, epoch);
	const response = (data ? { ...data, commits: [] } : {
		sessionId,
		files: [],
		truncated: false,
		sections: { staged: [], unstaged: [], untracked: [], committed: [] },
		commits: [],
		summary: { files: 0, additions: 0, deletions: 0 },
	}) as WorkspaceFilesResponse;
	return {
		...response,
		commits: (response.commits ?? []).map((commit) => ({ ...commit, files: commit.files ?? [] })),
		files: response.files ?? [],
		sections: response.sections ?? { staged: [], unstaged: [], untracked: [], committed: [] },
	};
}

async function fetchSessionWorkspaceHistory(sessionId: string, errorMessage: string, hostId?: string, branch: FilesBranchTarget = CHECKED_OUT_BRANCH, signal?: AbortSignal): Promise<WorkspaceHistoryResponse> {
	const missing = knownMissingWorkspace(sessionId, hostId);
	if (missing) throw missing;
	const epoch = workspaceRecoveryEpoch(sessionId, hostId);
	const query = branch.kind === "branch" ? { branch: branch.name }
		: branch.kind === "pull_request" ? { prNumber: branch.number, sourceUrl: branch.url || undefined }
		: undefined;
	const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/workspace/history", {
		params: query ? { path: { sessionId }, query } : { path: { sessionId } },
		signal,
	});
	if (error) throw recordWorkspaceResult(sessionId, hostId, error, response, errorMessage, epoch);
	if (!data) throw new Error(errorMessage);
	return {
		...data,
		commits: (data.commits ?? []).map((commit) => ({ ...commit, files: commit.files ?? [] })),
	} as WorkspaceHistoryResponse;
}

async function fetchSessionWorkspaceBranches(sessionId: string, errorMessage: string, hostId?: string): Promise<WorkspaceBranches> {
	const missing = knownMissingWorkspace(sessionId, hostId);
	if (missing) throw missing;
	const epoch = workspaceRecoveryEpoch(sessionId, hostId);
	const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/workspace/branches", {
		params: { path: { sessionId } },
	});
	if (error) throw recordWorkspaceResult(sessionId, hostId, error, response, errorMessage, epoch);
	if (!data) throw new Error(errorMessage);
	return { ...data, branches: data.branches ?? [] };
}

async function fetchWorkspaceCommitSelection({
	commitShas,
	errorMessage,
	hostId,
	sessionId,
	view,
	workspaceVersion,
}: {
	commitShas: readonly string[];
	errorMessage: string;
	hostId?: string;
	sessionId: string;
	view?: WorkspaceViewParams;
	workspaceVersion?: string;
}): Promise<WorkspaceCommitSelection> {
	const { data, error, response } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/workspace/history/selection", {
		params: { path: { sessionId } },
		body: { ...view, commitShas: [...commitShas], workspaceVersion },
	});
	if (error) throw workspaceRequestError(error, response, errorMessage);
	if (!data) throw new Error(errorMessage);
	return { ...data, files: data.files ?? [] } as WorkspaceCommitSelection;
}

// One SHA travels as commitSha, which every daemon reads; several need commitShas.
function commitParams(commitSha: string | undefined, commitShas: readonly string[] | undefined): { commitSha?: string; commitShas?: string[] } {
	if (commitShas && commitShas.length > 1) return { commitShas: [...commitShas] };
	return { commitSha: commitShas?.[0] ?? commitSha };
}

function selectionKeyFor(view: WorkspaceViewParams | undefined, commitSha: string | undefined, commitShas: readonly string[] | undefined): string {
	return workspaceSelectionKey(view, commitShas ?? (commitSha ? [commitSha] : []));
}

export const sessionWorkspaceFileQueryKey = (sessionId: string, path: string, scope: WorkspaceDiffScope = "combined", commitSha?: string, hostId?: string) =>
	hostId ? ["session-workspace-file", hostId, sessionId, scope, commitSha ?? "", path] as const
		: ["session-workspace-file", sessionId, scope, commitSha ?? "", path] as const;

async function fetchSessionWorkspaceFile(sessionId: string, path: string, scope: WorkspaceDiffScope, errorMessage: string, commitSha?: string, hostId?: string): Promise<WorkspaceFileDetail> {
	const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/workspace/file", {
		params: { path: { sessionId }, query: { path, section: scope === "combined" ? undefined : scope, commitSha } },
	});
	if (error) throw workspaceRequestError(error, response, errorMessage);
	if (!data) throw new Error(errorMessage);
	return data as WorkspaceFileDetail;
}

export type WorkspacePathResolution = components["schemas"]["WorkspacePathResolutionResponse"];

/**
 * Ask the daemon which session root owns a path. Resolves undefined when the
 * daemon cannot say (network failure, or a remote host running a build without
 * this route), so a caller always has a defined fallback.
 */
export async function resolveSessionWorkspacePath(sessionId: string, path: string, hostId?: string): Promise<WorkspacePathResolution | undefined> {
	try {
		const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/workspace/resolve", {
			params: { path: { sessionId }, query: { path } },
		});
		return error ? undefined : data;
	} catch {
		return undefined;
	}
}

async function fetchSessionPRFile(sessionId: string, number: number, sourceUrl: string, path: string, previousPath: string, errorMessage: string, commitSha?: string, hostId?: string): Promise<WorkspaceFileDetail> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/pr/{prNumber}/file", {
		params: { path: { sessionId, prNumber: number }, query: { path, previousPath, sourceUrl, commitSha } },
	});
	if (error) throw apiErrorException(error, errorMessage);
	if (!data) throw new Error(errorMessage);
	return data as WorkspaceFileDetail;
}

/** Cloud artifact files read as text at once; any other cloud file is read as text when it is small UTF-8 (cloudArtifactText). */
export const CLOUD_TEXT_ARTIFACT = /\.(md|markdown|mmd|mermaid|txt|log|csv|tsv|json|jsonl|ya?ml|toml|ini|conf|xml|svg|css|js|mjs|ts|tsx|jsx|py|go|rs|sh|sql|diff|patch|html?)$/i;

/** A cloud artifact read refused because the access prefix expired or the user lost access. */
export class CloudArtifactAccessError extends Error {
	readonly code: string = "CLOUD_ARTIFACT_ACCESS_ERROR";
}

// Artifact files live in the session's artifact directory, outside the git
// workspace, so they have no diff/status and aren't reachable through the
// workspace-files endpoint. Local preview hostnames can resolve to ::1, where
// another app may own the daemon's port. Read through the trusted daemon API
// instead, explicitly selecting the artifact root. Remote proxy and cloud URLs
// already identify their content endpoint and must keep their original routing.
// A cloud file is read through the cloud bridge, which carries the whole body
// as text; media is not asked for here, as its player or viewer loads it and
// handles a refused link. Other non-text files are asked for with HEAD only,
// and a small one is then read as bytes and kept as text when it is UTF-8.
async function fetchSessionArtifactFile(sessionId: string, path: string, rawUrl: string | undefined, errorMessage: string, cloud = false): Promise<WorkspaceFileDetail> {
	if (!rawUrl) throw new Error(errorMessage);
	const contentUrl = cloud ? rawUrl : artifactContentUrl(sessionId, path, rawUrl);
	if (!contentUrl) throw new Error(errorMessage);
	const media = fileMediaKind(path);
	if (cloud && media) return cloudMediaDetail(sessionId, path, contentUrl, media);
	const headOnly = cloud && !CLOUD_TEXT_ARTIFACT.test(path);
	const response = cloud
		? await cloudCpFetch(contentUrl, { method: headOnly ? "HEAD" : "GET" }).catch((cause: unknown) => { throw new Error(errorMessage, { cause }); })
		: media ? await probeLocalMedia(contentUrl) : await fetch(contentUrl);
	if (cloud && (response.status === 401 || response.status === 403)) throw new CloudArtifactAccessError(appI18n.t("artifacts.accessError"));
	if (cloud && response.status === 404) throw new Error(appI18n.t("artifacts.unavailable"));
	if (!response.ok) throw new Error(errorMessage);
	const headSize = Number(response.headers.get("content-length")) || 0;
	const sniffed = headOnly ? await cloudArtifactText(contentUrl, headSize) : undefined;
	const { binary, bytes, content, size, truncated } = sniffed
		?? (media || headOnly
			? { binary: true, bytes: new Uint8Array(), content: "", size: headSize, truncated: false }
			: await readArtifactTextResponse(response));
	// Only a complete text file can be edited: the save sends it back whole.
	const editable = !binary && !truncated && size <= MAX_ARTIFACT_TEXT_BYTES;
	return {
		additions: 0,
		binary,
		content: binary ? "" : content,
		contentTruncated: truncated,
		deleted: false,
		deletions: 0,
		diff: "",
		diffTruncated: false,
		editable,
		fileFingerprint: editable ? await artifactFingerprint(bytes) : "",
		imageMediaType: media === "image" ? response.headers.get("content-type") ?? "image" : undefined,
		mediaVersion: media || officeKind(path) ? response.headers.get("etag") ?? response.headers.get("last-modified") ?? undefined : undefined,
		path,
		sessionId,
		size,
		status: "unmodified",
		workspaceVersion: "",
	};
}

/** The version is the one in the URL, so it changes with the file and not with the access link. */
function cloudMediaDetail(sessionId: string, path: string, url: string, media: FileMediaKind): WorkspaceFileDetail {
	return {
		additions: 0,
		binary: true,
		content: "",
		contentTruncated: false,
		deleted: false,
		deletions: 0,
		diff: "",
		diffTruncated: false,
		editable: false,
		fileFingerprint: "",
		imageMediaType: media === "image" ? "image" : undefined,
		mediaVersion: new URL(url).searchParams.get("v") ?? undefined,
		path,
		sessionId,
		size: 0,
		status: "unmodified",
		workspaceVersion: "",
	};
}

/** Older daemons only allow GET here; its body is dropped, as media elements stream their own. */
async function probeLocalMedia(url: string): Promise<Response> {
	const head = await fetch(url, { method: "HEAD" });
	if (head.status !== 405) return head;
	const response = await fetch(url);
	void response.body?.cancel();
	return response;
}

/**
 * A cloud file without a text extension, read as bytes when it is small and
 * kept as text when they are UTF-8; undefined leaves it binary.
 */
async function cloudArtifactText(url: string, size: number): Promise<{ binary: boolean; bytes: Uint8Array; content: string; size: number; truncated: boolean } | undefined> {
	if (size <= 0 || size > MAX_TEXT_PREVIEW_BYTES) return undefined;
	let bytes: Uint8Array;
	try {
		bytes = await aoBridge.cloudArtifact.fetch(url);
	} catch {
		return undefined;
	}
	const decoded = decodeArtifactText(bytes, false);
	return decoded.binary ? undefined : { ...decoded, bytes, size: bytes.byteLength, truncated: false };
}

async function readArtifactTextResponse(response: Response): Promise<{ binary: boolean; bytes: Uint8Array; content: string; size: number; truncated: boolean }> {
	const { bytes, size, truncated } = await readBoundedResponseBytes(response, MAX_TEXT_PREVIEW_BYTES);
	const decoded = decodeArtifactText(bytes, truncated);
	// A cut read stops before the end, so only the server knows the whole size; 0 when it does not say.
	const headerSize = Number(response.headers.get("content-length")) || 0;
	return { ...decoded, bytes, size: !truncated ? size : headerSize > MAX_TEXT_PREVIEW_BYTES ? headerSize : 0, truncated };
}

export type ArtifactSource = { content: string; fingerprint: string };

/** A local text artifact's whole content as it is now, past what the file view shows, with the fingerprint a save must name. */
export async function fetchArtifactSource(sessionId: string, path: string, rawUrl: string | undefined, errorMessage: string): Promise<ArtifactSource> {
	const url = artifactContentUrl(sessionId, path, rawUrl);
	const response = url ? await fetch(url, { cache: "no-store" }) : undefined;
	if (!response?.ok) throw new Error(errorMessage);
	const { bytes, truncated } = await readBoundedResponseBytes(response, MAX_ARTIFACT_SOURCE_BYTES);
	const { binary, content } = decodeArtifactText(bytes, truncated);
	if (binary || truncated) throw new Error(errorMessage);
	return { content, fingerprint: await artifactFingerprint(bytes) };
}

/** The hex SHA-256 of an artifact's bytes, the fingerprint its write endpoint checks. */
async function artifactFingerprint(bytes: Uint8Array): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function readBoundedResponseBytes(response: Response, limit: number): Promise<{ bytes: Uint8Array; size: number; truncated: boolean }> {
	if (!response.body) {
		const buffer = await response.arrayBuffer();
		const bytes = new Uint8Array(buffer);
		return { bytes: bytes.slice(0, limit), size: bytes.byteLength, truncated: bytes.byteLength > limit };
	}

	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	let truncated = false;
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		const remaining = limit - total;
		if (value.byteLength > remaining) {
			if (remaining > 0) chunks.push(value.slice(0, remaining));
			total += value.byteLength;
			truncated = true;
			await reader.cancel();
			break;
		}
		chunks.push(value);
		total += value.byteLength;
	}

	const kept = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	const bytes = new Uint8Array(kept);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { bytes, size: total, truncated };
}

function decodeArtifactText(bytes: Uint8Array, truncated: boolean): { binary: boolean; content: string } {
	if (bytes.includes(0)) return { binary: true, content: "" };
	try {
		return { binary: false, content: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
	} catch {
		if (truncated) {
			for (let trim = 1; trim < 4 && trim < bytes.byteLength; trim += 1) {
				try {
					return { binary: false, content: new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(0, bytes.byteLength - trim)) };
				} catch {
					// Invalid UTF-8 away from the bounded suffix is handled below as binary.
				}
			}
		}
		return { binary: true, content: "" };
	}
}

export function sessionArtifactFileQueryOptions(sessionId: string, path: string, rawUrl: string | undefined, errorMessage = "Unable to load artifact", cloud = false): UseQueryOptions<WorkspaceFileDetail> {
	const media = fileMediaKind(path);
	return {
		queryKey: ["session-artifact-file", rawUrl ?? "", sessionId, path],
		queryFn: () => fetchSessionArtifactFile(sessionId, path, rawUrl, errorMessage, cloud),
		// A missing cloud file or a refused link does not change on retry. A
		// cloud file's URL changes with the file, so a read never goes stale
		// (and window focus does not carry the file over IPC again).
		...(cloud ? { retry: false, staleTime: Infinity } : {}),
		// Known at once, so a fresh link keeps the viewer mounted and it asks for only one.
		...(cloud && media && rawUrl ? { initialData: cloudMediaDetail(sessionId, path, rawUrl, media) } : {}),
	};
}

// Shared so the diff view (expand-on-demand) and the plain read-only viewer
// always resolve to the same cache entry for a given (session, path).
export function sessionWorkspaceFileQueryOptions(sessionId: string, path: string, errorMessage = "Unable to load workspace file", scope: WorkspaceDiffScope = "combined", commitSha?: string, hostId?: string) {
	return {
		queryKey: sessionWorkspaceFileQueryKey(sessionId, path, scope, commitSha, hostId),
		queryFn: () => fetchSessionWorkspaceFile(sessionId, path, scope, errorMessage, commitSha, hostId),
		...(cloudHostOrg(hostId) ? { retry: retryWorkspaceRead } : {}),
		staleTime: 5_000,
	};
}

export function sessionMemoryFileQueryKey(sessionId: string, path: string, hostId?: string, rootId?: string) {
	return hostId
		? ["session-memory-file", hostId, sessionId, rootId ?? "", path] as const
		: ["session-memory-file", sessionId, rootId ?? "", path] as const;
}

async function fetchSessionMemoryFile(sessionId: string, path: string, errorMessage: string, hostId?: string, rootId?: string): Promise<WorkspaceFileDetail> {
	const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/memory/file", {
		params: { path: { sessionId }, query: rootId ? { path, rootId } : { path } },
	});
	if (error) throw workspaceRequestError(error, response, errorMessage);
	if (!data) throw new Error(errorMessage);
	return data as WorkspaceFileDetail;
}

export function sessionMemoryFileQueryOptions(sessionId: string, path: string, errorMessage = "Unable to load workspace file", hostId?: string, rootId?: string): UseQueryOptions<WorkspaceFileDetail> {
	return {
		queryKey: sessionMemoryFileQueryKey(sessionId, path, hostId, rootId),
		queryFn: () => fetchSessionMemoryFile(sessionId, path, errorMessage, hostId, rootId),
		staleTime: 5_000,
	};
}

export const sessionLocalFileQueryKey = (sessionId: string, path: string) =>
	["session-local-file", sessionId, path] as const;

export function localFileDetailFromInspect(sessionId: string, inspected: LocalFileInspectResult): WorkspaceFileDetail {
	if (inspected.kind === "media") {
		const version = `${inspected.mtimeMs}:${inspected.size}`;
		return {
			sessionId,
			path: inspected.path,
			content: "",
			size: inspected.size,
			binary: true,
			deleted: false,
			contentTruncated: false,
			diff: "",
			diffTruncated: false,
			status: "unmodified",
			additions: 0,
			deletions: 0,
			editable: false,
			fileFingerprint: version,
			mediaVersion: version,
			mediaUrl: inspected.mediaUrl,
		};
	}
	if (inspected.kind === "text") {
		return {
			sessionId,
			path: inspected.path,
			content: inspected.content,
			size: inspected.size,
			binary: false,
			deleted: false,
			contentTruncated: inspected.truncated,
			diff: "",
			diffTruncated: false,
			status: "unmodified",
			additions: 0,
			deletions: 0,
			editable: false,
			fileFingerprint: `${inspected.mtimeMs}:${inspected.size}`,
		};
	}
	return {
		sessionId,
		path: inspected.path,
		content: "",
		size: inspected.kind === "binary" ? inspected.size : 0,
		binary: true,
		deleted: false,
		contentTruncated: false,
		diff: "",
		diffTruncated: false,
		status: "unmodified",
		additions: 0,
		deletions: 0,
		editable: false,
	};
}

async function fetchSessionLocalFile(sessionId: string, path: string, errorMessage: string): Promise<WorkspaceFileDetail> {
	try {
		const inspected = await aoBridge.localFile.inspect({ sessionId, path });
		return localFileDetailFromInspect(sessionId, inspected);
	} catch (error) {
		throw error instanceof Error && error.message.trim() ? error : new AoError("LOCAL_FILE_INSPECT_FAILED", errorMessage);
	}
}

export function sessionLocalFileQueryOptions(sessionId: string, path: string, errorMessage = "Unable to load file"): UseQueryOptions<WorkspaceFileDetail> {
	return {
		queryKey: sessionLocalFileQueryKey(sessionId, path),
		queryFn: () => fetchSessionLocalFile(sessionId, path, errorMessage),
		staleTime: 5_000,
	};
}

export function sessionSourceFileQueryOptions(
	sessionId: string,
	source: FilesSource,
	path: string,
	errorMessage = "Unable to load file",
	scope: WorkspaceDiffScope = "combined",
	commitSha?: string,
	previousPath = "",
	hostId?: string,
): UseQueryOptions<WorkspaceFileDetail> {
	if (source.kind === "snapshot")
		return {
			queryKey: ["session-snapshot-file", hostId ?? "local", sessionId, JSON.stringify(source), path],
			queryFn: async ({ signal }) => {
				const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/workspace/file", {
					signal,
					params: { path: { sessionId }, query: { path, ...snapshotQuery(source) } },
				});
				if (error) throw workspaceRequestError(error, response, errorMessage);
				if (!data) throw new Error(errorMessage);
    if (!data.historical) throw new WorkspaceRequestError("This host does not support snapshot file browsing. Update its daemon to open this revision.","WORKSPACE_SNAPSHOT_UNSUPPORTED",400);
				return data as WorkspaceFileDetail;
			},
			retry: retryWorkspaceRead,
			staleTime: Infinity,
		};
	if (source.kind === "workspace") return sessionWorkspaceFileQueryOptions(sessionId, path, errorMessage, scope, commitSha, hostId);
	if (source.kind === "memory") return sessionMemoryFileQueryOptions(sessionId, path, errorMessage, hostId, source.rootId);
	if (source.kind === "local") return sessionLocalFileQueryOptions(sessionId, path, errorMessage);
	if (source.kind === "artifact") return sessionArtifactFileQueryOptions(sessionId, path, source.rawUrl, errorMessage, source.cloud);
	return {
		queryKey: hostId
			? ["session-source-file", hostId, sessionId, "pull_request", source.url, source.snapshot ?? "", commitSha ?? "", path]
			: ["session-source-file", sessionId, "pull_request", source.url, source.snapshot ?? "", commitSha ?? "", path],
		queryFn: () => fetchSessionPRFile(sessionId, source.number, source.url, path, previousPath, errorMessage, commitSha, hostId),
	};
}

/** `selectionKey` names the view and commits read (workspaceSelectionKey); "" is the worktree's own scope or range. */

export const sessionWorkspaceDiffsQueryKey = (
	sessionId: string,
	scope: WorkspaceDiffScope,
	paths: readonly string[],
	contextLines: number,
	ignoreWhitespace: boolean,
	workspaceVersion?: string,
	selectionKey?: string,
	hostId?: string,
) => hostId ? ["session-workspace-diffs", hostId, sessionId, scope, selectionKey ?? "", paths, contextLines, ignoreWhitespace, workspaceVersion ?? ""] as const
	: ["session-workspace-diffs", sessionId, scope, selectionKey ?? "", paths, contextLines, ignoreWhitespace, workspaceVersion ?? ""] as const;

/**
 * Patches for `paths`. `view` reads another branch or a PR; `commitShas` (or
 * the single `commitSha`) narrows the committed scope to those commits.
 */
export function sessionWorkspaceDiffsQueryOptions({
	contextLines = 3,
	errorMessage = "Unable to load workspace changes",
	ignoreWhitespace = false,
	paths,
	scope,
	sessionId,
	workspaceVersion,
	commitSha,
	commitShas,
	view,
	hostId,
}: {
	contextLines?: number;
	errorMessage?: string;
	ignoreWhitespace?: boolean;
	paths: readonly string[];
	scope: WorkspaceDiffScope;
	sessionId: string;
	workspaceVersion?: string;
	commitSha?: string;
	commitShas?: readonly string[];
	view?: WorkspaceViewParams;
	hostId?: string;
}) {
	return {
		queryKey: sessionWorkspaceDiffsQueryKey(sessionId, scope, paths, contextLines, ignoreWhitespace, workspaceVersion, selectionKeyFor(view, commitSha, commitShas), hostId),
		queryFn: async ({ signal }: { signal?: AbortSignal } = {}): Promise<WorkspaceDiffsResponse> => {
			const { data, error, response } = await clientForSessionHost(hostId).POST("/api/v1/sessions/{sessionId}/workspace/diffs", {
				signal,
				params: { path: { sessionId } },
				body: { ...view, ...commitParams(commitSha, commitShas), contextLines, ignoreWhitespace, paths: [...paths], scope, workspaceVersion },
			});
			if (error) throw workspaceRequestError(error, response, errorMessage);
			if (!data) throw new Error(errorMessage);
			return data;
		},
		retry: retryWorkspaceRead,
	};
}

export async function fetchWorkspaceFileRevision({
	errorMessage = "Unable to load file revision",
	expectedRevision,
	path,
	scope,
	sessionId,
	side,
	workspaceVersion,
	commitSha,
	commitShas,
	view,
	hostId,
	signal,
}: {
	errorMessage?: string;
	expectedRevision?: string;
	path: string;
	scope: WorkspaceDiffScope;
	sessionId: string;
	side: "before" | "after";
	workspaceVersion?: string;
	commitSha?: string;
	commitShas?: readonly string[];
	view?: WorkspaceViewParams;
	hostId?: string;
	signal?: AbortSignal;
}): Promise<WorkspaceFileRevision> {
	const commits = commitParams(commitSha, commitShas);
	const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/workspace/file/revision", {
		signal,
		params: {
			path: { sessionId },
			query: { path, scope, side, workspaceVersion, expectedRevision, ...view, commitSha: commits.commitSha, commitShas: commits.commitShas?.join(","), snapshot: scope === "committed" && (view !== undefined || commitShas !== undefined) ? true : undefined },
		},
	});
	if (error) throw workspaceRequestError(error, response, errorMessage);
	if (!data) throw new Error(errorMessage);
	return data;
}

export async function fetchPRFileRevision(sessionId: string, number: number, sourceUrl: string, path: string, side: "before" | "after", commitSha?: string, hostId?: string): Promise<WorkspaceFileRevision> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/pr/{prNumber}/file/revision", {
		params: { path: { sessionId, prNumber: number }, query: { path, side, sourceUrl, commitSha } },
	});
	if (error || !data) throw apiErrorException(error, "Unable to load pull request file revision");
	return data as WorkspaceFileRevision;
}

export function sessionWorkspaceFileRevisionQueryOptions({
	path,
	scope,
	sessionId,
	side,
	workspaceVersion,
	commitSha,
	commitShas,
	view,
	hostId,
}: {
	path: string;
	scope: WorkspaceDiffScope;
	sessionId: string;
	side: "before" | "after";
	workspaceVersion?: string;
	commitSha?: string;
	commitShas?: readonly string[];
	view?: WorkspaceViewParams;
	hostId?: string;
}) {
	const selectionKey = selectionKeyFor(view, commitSha, commitShas);
	return {
		queryKey: hostId ? ["session-workspace-file-revision", hostId, sessionId, scope, selectionKey, side, path, workspaceVersion ?? ""] as const
			: ["session-workspace-file-revision", sessionId, scope, selectionKey, side, path, workspaceVersion ?? ""] as const,
		queryFn: () => fetchWorkspaceFileRevision({ sessionId, path, scope, side, workspaceVersion, commitSha, commitShas, view, hostId }),
		retry: retryWorkspaceRead,
	};
}

/** The full contents the review pane loads up front for a file whose patch ends on its last hunk. */
export const filesReviewEndOfFileQueryKey = (
	sessionId: string,
	scope: WorkspaceDiffScope,
	selectionKey: string,
	path: string,
	fileFingerprint: string,
	patchIdentity: string,
	hostId?: string,
) => hostId ? ["files-review-end-of-file", hostId, sessionId, scope, selectionKey, path, fileFingerprint, patchIdentity] as const
	: ["files-review-end-of-file", sessionId, scope, selectionKey, path, fileFingerprint, patchIdentity] as const;

export function sessionSourceFileRevisionQueryOptions({
	path,
	scope,
	sessionId,
	side,
	source,
	workspaceVersion,
	commitSha,
	hostId,
}: {
	path: string;
	scope: WorkspaceDiffScope;
	sessionId: string;
	side: "before" | "after";
	source: FilesSource;
	workspaceVersion?: string;
	commitSha?: string;
	hostId?: string;
}): UseQueryOptions<WorkspaceFileRevision> {
 if(source.kind === "snapshot") return sessionWorkspaceFileRevisionQueryOptions({path,scope:"committed",sessionId,side,view:source.view,commitShas:source.commitShas,hostId});
	if (source.kind === "workspace") {
		if (commitSha || !workspaceVersion) return sessionWorkspaceFileRevisionQueryOptions({ path, scope, sessionId, side, workspaceVersion, commitSha, hostId });
		// A live file's own version is not the workspace version this read is checked against: it only keeps each version's text apart.
		const live = sessionWorkspaceFileRevisionQueryOptions({ path, scope, sessionId, side, hostId });
		return { ...live, queryKey: [...live.queryKey, workspaceVersion] };
	}
	if (source.kind === "pull_request") {
		return {
			queryKey: hostId ? ["session-source-file-revision", hostId, sessionId, "pull_request", source.url, source.snapshot ?? "", commitSha ?? "", side, path] as const
				: ["session-source-file-revision", sessionId, "pull_request", source.url, source.snapshot ?? "", commitSha ?? "", side, path] as const,
			queryFn: () => fetchPRFileRevision(sessionId, source.number, source.url, path, side, commitSha, hostId),
		};
	}
	// Artifacts have no split before/after comparison — they're not diffed
	// against anything, just standalone output files. Callers gate this query
	// with `enabled: detail.deleted || detail.contentTruncated`, neither of
	// which an artifact ever sets, so the queryFn below never actually runs;
	// it still needs to type-check and exist, since options are constructed
	// unconditionally before `enabled` is evaluated.
	return {
		queryKey: ["session-source-file-revision", sessionId, "artifact", side, path] as const,
		queryFn: (): Promise<WorkspaceFileRevision> => {
			throw new Error("Artifact sources do not support file revisions");
		},
	};
}

export async function updateSessionWorkspaceFile({
	content,
	expectedFileFingerprint,
	path,
	sessionId,
	hostId,
}: {
	content: string;
	expectedFileFingerprint: string;
	path: string;
	sessionId: string;
	hostId?: string;
}): Promise<WorkspaceFileDetail> {
	const { data, error } = await clientForSessionHost(hostId).PUT("/api/v1/sessions/{sessionId}/workspace/file", {
		params: { path: { sessionId } },
		body: { content, expectedFileFingerprint, path },
	});
	if (error) throw apiErrorException(error, "Unable to save workspace file");
	if (!data) throw new Error("Unable to save workspace file");
	return data as WorkspaceFileDetail;
}

export async function updateSessionMemoryFile({
	content,
	expectedFileFingerprint,
	path,
	rootId,
	sessionId,
	hostId,
}: {
	content: string;
	expectedFileFingerprint: string;
	path: string;
	rootId?: string;
	sessionId: string;
	hostId?: string;
}): Promise<WorkspaceFileDetail> {
	const { data, error } = await clientForSessionHost(hostId).PUT("/api/v1/sessions/{sessionId}/memory/file", {
		params: { path: { sessionId } },
		body: rootId ? { content, expectedFileFingerprint, path, rootId } : { content, expectedFileFingerprint, path },
	});
	if (error) throw apiErrorException(error, "Unable to save memory file");
	if (!data) throw new Error("Unable to save memory file");
	return data as WorkspaceFileDetail;
}

/**
 * Replaces the content of one listed artifact file, provided it still holds
 * the content the edit started from, and returns its new fingerprint.
 */
export async function updateSessionArtifactFile({
	content,
	expectedFileFingerprint,
	path,
	sessionId,
	hostId,
}: {
	content: string;
	expectedFileFingerprint: string;
	path: string;
	sessionId: string;
	hostId?: string;
}): Promise<components["schemas"]["ArtifactFileResponse"]> {
	const { data, error } = await clientForSessionHost(hostId).PUT("/api/v1/sessions/{sessionId}/artifact-files", {
		params: { path: { sessionId } },
		body: { content, expectedFileFingerprint, path },
	});
	if (error) throw apiErrorException(error, "Unable to save artifact");
	if (!data) throw new Error("Unable to save artifact");
	return data;
}

// Chromium refuses a keepalive request once the bodies of those in flight pass 64 KiB.
const KEEPALIVE_BODY_BYTES = 60_000;

/**
 * The same save as updateSessionArtifactFile, for a page about to go away:
 * the request starts before this returns, and with a body that fits
 * keepalive's limit it also outlives the page.
 */
export function saveSessionArtifactFileNow({ content, expectedFileFingerprint, path, sessionId }: {
	content: string;
	expectedFileFingerprint: string;
	path: string;
	sessionId: string;
}): Promise<components["schemas"]["ArtifactFileResponse"]> {
	const body = JSON.stringify({ content, expectedFileFingerprint, path });
	return fetch(`${getApiBaseUrl()}/api/v1/sessions/${encodeURIComponent(sessionId)}/artifact-files`, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body,
		keepalive: new TextEncoder().encode(body).byteLength <= KEEPALIVE_BODY_BYTES,
	}).then(async (response) => {
		const data: unknown = await response.json().catch(() => null);
		if (!response.ok) throw apiErrorException(data, "Unable to save artifact");
		if (!data) throw new AoError("ARTIFACT_SAVE_EMPTY_RESPONSE", "Unable to save artifact");
		return data as components["schemas"]["ArtifactFileResponse"];
	});
}

/** Deletes one listed file from the session's artifact directory. */
export async function deleteSessionArtifactFile({ path, sessionId, hostId }: { path: string; sessionId: string; hostId?: string }): Promise<void> {
	const { error } = await clientForSessionHost(hostId).DELETE("/api/v1/sessions/{sessionId}/artifact-files", {
		params: { path: { sessionId }, query: { path } },
	});
	if (error) throw apiErrorException(error, "Unable to delete artifact");
}

export function sessionWorkspaceSearchQueryOptions(
	sessionId: string,
	query: string,
	errorMessage = "Unable to search workspace files",
	hostId?: string,
	limit = 100,
) {
	return {
		queryKey: hostId ? ["session-workspace-search", hostId, sessionId, query, limit] as const : ["session-workspace-search", sessionId, query, limit] as const,
		queryFn: async ({ signal }: { signal?: AbortSignal } = {}): Promise<WorkspaceFileSearchResponse> => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/sessions/{sessionId}/workspace/search", {
				params: { path: { sessionId }, query: { query, limit } },
				signal,
			});
			if (error) throw apiErrorException(error, errorMessage);
			if (!data) throw new Error(errorMessage);
			return data;
		},
	};
}

// Shared so SessionFileExplorer and SessionInspector resolve to the same cache
// entry while SSE invalidation remains the normal refresh path.
export function sessionWorkspaceFilesQueryOptions(sessionId: string, errorMessage = "Unable to load workspace files", hostId?: string) {
	return {
		queryKey: sessionWorkspaceFilesQueryKey(sessionId, hostId),
		queryFn: ({ signal }: { signal?: AbortSignal } = {}) => fetchSessionWorkspaceFiles(sessionId, errorMessage, hostId, signal),
		retry: retryWorkspaceRead,
		refetchOnWindowFocus: false,
		...(cloudHostOrg(hostId) ? CLOUD_MANIFEST_POLLING : {}),
	};
}

// Cloud reports only files a person saved, so the manifest is polled for the agent's edits.
const CLOUD_MANIFEST_POLLING = {
	retry: (failureCount: number, error: Error) => !(error instanceof WorkspaceRequestError && error.status === 504) && retryWorkspaceRead(failureCount, error),
	refetchInterval: (query: Parameters<typeof manifestFailedPolls>[0]) => manifestPollInterval(manifestFailedPolls(query)),
	refetchOnWindowFocus: manifestPollingStopped,
};

const historyKeyPrefix = (sessionId: string, hostId?: string) =>
	hostId ? ["session-workspace-history", hostId, sessionId] as const : ["session-workspace-history", sessionId] as const;
const branchesQueryKey = (sessionId: string, hostId?: string) =>
	hostId ? ["session-workspace-branches", hostId, sessionId] as const : ["session-workspace-branches", sessionId] as const;

/**
 * The commits a branch lists. The checked-out branch keeps its original key;
 * another branch or a PR is keyed by the tip the branch list shows, so a moved
 * tip reads a new history.
 */
export function sessionWorkspaceHistoryQueryOptions(sessionId: string, errorMessage = "Unable to load workspace history", hostId?: string, branch: FilesBranchTarget = CHECKED_OUT_BRANCH) {
	const prefix = historyKeyPrefix(sessionId, hostId);
	return {
		queryKey: branch.kind === "branch" ? [...prefix, "branch", branch.name, branch.tipSha ?? ""] as const
			: branch.kind === "pull_request" ? [...prefix, "pr", branch.url, branch.tipSha ?? ""] as const
			: prefix,
		queryFn: ({ signal }: { signal?: AbortSignal } = {}) => fetchSessionWorkspaceHistory(sessionId, errorMessage, hostId, branch, signal),
		staleTime: Infinity,
		retry: retryWorkspaceRead,
	};
}

/** The branches and PRs the review can read. Refetched when the branch menu opens, since nothing watches other branches. */
export function sessionWorkspaceBranchesQueryOptions(sessionId: string, errorMessage = "Unable to load branches", hostId?: string) {
	return {
		queryKey: branchesQueryKey(sessionId, hostId),
		queryFn: () => fetchSessionWorkspaceBranches(sessionId, errorMessage, hostId),
		staleTime: 15_000,
		retry: retryWorkspaceRead,
	};
}

/**
 * The files changed by ticked commits taken together, or by a view's whole
 * range. Its inputs are immutable SHAs (and the checked-out manifest version),
 * so a result never goes stale.
 */
export function sessionWorkspaceCommitSelectionQueryOptions({
	commitShas,
	errorMessage = "Unable to combine commits",
	hostId,
	selectionKey,
	sessionId,
	view,
	workspaceVersion,
}: {
	commitShas: readonly string[];
	errorMessage?: string;
	hostId?: string;
	selectionKey: string;
	sessionId: string;
	view?: WorkspaceViewParams;
	workspaceVersion?: string;
}) {
	return {
		queryKey: hostId ? ["session-workspace-commit-selection", hostId, sessionId, selectionKey, workspaceVersion ?? ""] as const
			: ["session-workspace-commit-selection", sessionId, selectionKey, workspaceVersion ?? ""] as const,
		queryFn: () => fetchWorkspaceCommitSelection({ commitShas, errorMessage, hostId, sessionId, view, workspaceVersion }),
		staleTime: Infinity,
		retry: retryWorkspaceRead,
	};
}

/** A moved tip or base: refetch the branch list and the views' histories, whose new tips key new reads. */
export function invalidateWorkspaceViews(queryClient: QueryClient, sessionId: string, hostId?: string) {
	const prefix = historyKeyPrefix(sessionId, hostId);
	void queryClient.invalidateQueries({ queryKey: branchesQueryKey(sessionId, hostId) });
	void queryClient.invalidateQueries({ queryKey: prefix, predicate: (query) => query.queryKey.length > prefix.length });
}

export function workspaceFilesRefetchInterval(state: WorkspaceFileConnectionState, degraded = false): false | number {
	return state === "degraded" || degraded ? WORKSPACE_FILES_DEGRADED_REFETCH_MS : false;
}

export function useWorkspaceFileConnectionState(sessionId: string, hostId?: string): WorkspaceFileConnectionState {
	const subscribe = useCallback(
		(listener: () => void) => subscribeWorkspaceFileConnectionState(sessionId, listener, hostId),
		[sessionId, hostId],
	);
	const getSnapshot = useCallback(() => getWorkspaceFileConnectionState(sessionId, hostId), [sessionId, hostId]);
	return useSyncExternalStore(subscribe, getSnapshot);
}

export function isChangedWorkspaceFile(file: WorkspaceFileSummary): boolean {
	return file.status !== "unmodified";
}

const REVIEW_PREFETCH_QUIET_MS = 350;
const REVIEW_CLEANUP_INTERVAL_MS = 2_000;

function removeInvalidatedReviewQueries(queryClient: QueryClient, sessionId: string, target: ReviewTarget, hostId?: string) {
	const owner = hostId ? [hostId, sessionId] : [sessionId];
	for (const [name, fields] of [["session-workspace-diffs", 4], ["files-review-end-of-file", 3]] as const) {
		const queryKey = [name, ...owner, target.scope, target.selectionKey ?? ""];
		queryClient.removeQueries({
			queryKey,
			fetchStatus: "idle",
			predicate: (query) => query.queryKey.length === queryKey.length + fields && query.state.isInvalidated && query.getObserversCount() === 0,
		});
	}
}

export function useSessionWorkspaceFilesChangedCount(sessionId: string | undefined, hostId?: string, prefetchReview = true, enabled = true): number | undefined {
	const queryClient = useQueryClient();
	const cleanupTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const query = useQuery({
		...sessionWorkspaceFilesQueryOptions(sessionId ?? "", "Unable to load workspace files", hostId),
		enabled: enabled && Boolean(sessionId),
		select: (data: WorkspaceFilesResponse) => data.files.filter(isChangedWorkspaceFile).length,
	});
	useEffect(() => {
		if (!sessionId || !enabled) return;
		const unsubscribe = subscribeWorkspaceFileChanges(sessionId, queryClient, hostId);
		return () => {
			clearTimeout(cleanupTimer.current);
			cleanupTimer.current = undefined;
			unsubscribe();
		};
	}, [queryClient, sessionId, hostId, enabled]);
	useEffect(() => {
		if (!sessionId || !prefetchReview || query.data === undefined || cloudHostOrg(hostId)) return;
		const key = sessionUiKey(sessionId, hostId);
		const currentWorkspace = () => {
			if (!followsDefaultSelection(useUiStore.getState().inspectorSessions[key]?.filesSelection)) return;
			return queryClient.getQueryData<WorkspaceFilesResponse>(sessionWorkspaceFilesQueryKey(sessionId, hostId));
		};
		const warm = () => {
			clearTimeout(cleanupTimer.current);
			cleanupTimer.current = undefined;
			const data = currentWorkspace();
			if (data) void prefetchDefaultWorkspaceReviewDiffs(queryClient, sessionId, data, hostId).catch(() => {});
		};
		if (!prefetchedReviews.get(queryClient)?.has(key) || query.data === 0) return warm();
		cleanupTimer.current ??= setTimeout(() => {
			cleanupTimer.current = undefined;
			const data = currentWorkspace();
			if (data?.sections) removeInvalidatedReviewQueries(queryClient, sessionId, defaultWorkspaceReviewTarget(data), hostId);
		}, REVIEW_CLEANUP_INTERVAL_MS);
		const timer = setTimeout(warm, REVIEW_PREFETCH_QUIET_MS);
		return () => clearTimeout(timer);
	}, [query.data, query.dataUpdatedAt, queryClient, sessionId, hostId, prefetchReview]);
	return sessionId ? query.data : undefined;
}

// Must match WorkspaceReviewPane: the Files tab requests these batches, with
// this context size, and then full contents for files whose patch ends on the
// last hunk. A mismatch leaves the tab on "Loading diff…".
const REVIEW_PREFETCH_EOF_MAX = 40;
const REVIEW_PREFETCH_EOF_MAX_BYTES = 128 * 1024;
const MAX_PREFETCHED_REVIEW_TARGETS = 4;
const REVIEW_PREFETCH_GC_MS = 5 * 60 * 1000;
const prefetchedReviews = new WeakMap<QueryClient, Map<string, { token: string; sessionId: string; hostId?: string }>>();

function evictInactivePrefetchedReviewQueries(queryClient: QueryClient, sessionId: string, hostId?: string): void {
	queryClient.removeQueries({
		predicate: (query) => {
			if (query.getObserversCount() > 0) return false;
			const key = query.queryKey;
			if (!Array.isArray(key) || key.length < 2) return false;
			if (key[0] !== "session-workspace-diffs" && key[0] !== "files-review-end-of-file") return false;
			return hostId ? key[1] === hostId && key[2] === sessionId : key[1] === sessionId;
		},
	});
}

function isDeferredReviewFile(file: WorkspaceFileSummary) {
	if (file.binary) return false;
	const name = file.path.split("/").pop()?.toLowerCase() ?? "";
	return file.size > 512 * 1024 || /^(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|go\.sum|cargo\.lock)$/.test(name);
}

/**
 * What the Files review opens on while nothing is picked: the uncommitted
 * changes, else the branch's commits (Changes, on an older daemon). Built
 * through the same helper as the pane's own target, so the keys match.
 */
export function defaultWorkspaceReviewTarget(data: WorkspaceFilesResponse): ReviewTarget {
	const legacy = isLegacyManifest(data);
	return buildReviewTarget({ branch: CHECKED_OUT_BRANCH, changes: defaultChanges(CHECKED_OUT_BRANCH, data, legacy), manifest: data, legacy });
}

export async function prefetchDefaultWorkspaceReviewDiffs(queryClient: QueryClient, sessionId: string, data: WorkspaceFilesResponse, hostId?: string) {
	// The Files tab count can be seeded from a files array alone. Prefetch only
	// runs against a full workspace response.
	if (!data.sections) {
		prefetchedReviews.get(queryClient)?.delete(sessionUiKey(sessionId, hostId));
		return;
	}
	await prefetchReviewTargetDiffs(queryClient, { sessionId, hostId, target: defaultWorkspaceReviewTarget(data), cacheKey: sessionUiKey(sessionId, hostId) });
}

/**
 * Reads a ready review target's first page the way the review pane will: its
 * diff batches, then full contents for files whose patch ends on the last
 * hunk. cacheKey names the target among a session's prefetches, so a repeat
 * with every batch still cached sends nothing.
 */
export async function prefetchReviewTargetDiffs(queryClient: QueryClient, { cacheKey, hostId, ignoreWhitespace = false, sessionId, target }: {
	cacheKey: string;
	hostId?: string;
	/** Must match the pane's: it is part of the diffs' query key. */
	ignoreWhitespace?: boolean;
	sessionId: string;
	target: ReviewTarget;
}) {
	const files = (target.files ?? []).slice(0, WORKSPACE_REVIEW_PAGE_SIZE).filter((file) => !isDeferredReviewFile(file));
	const token = `${target.workspaceVersion ?? ""}:${target.scope}:${target.selectionKey}:${ignoreWhitespace}:${files.map((file) => file.path).join("\n")}`;

	let reviews = prefetchedReviews.get(queryClient);
	if (!reviews) {
		reviews = new Map();
		prefetchedReviews.set(queryClient, reviews);
	}
	if (files.length === 0 && !reviews.has(cacheKey)) return;
	const previous = reviews.get(cacheKey);
	let request = previous?.token === token ? previous : { token, sessionId, hostId };
	reviews.delete(cacheKey);
	reviews.set(cacheKey, request);
	if (reviews.size > MAX_PREFETCHED_REVIEW_TARGETS) {
		const oldest = reviews.entries().next().value;
		if (oldest !== undefined) {
			reviews.delete(oldest[0]);
			evictInactivePrefetchedReviewQueries(queryClient, oldest[1].sessionId, oldest[1].hostId);
		}
	}

	try {
		const { REVIEW_CONTEXT_LINES, endsAtLastHunk, patchIdentity } = await import("../components/diffs/trailingContext");
		const { parsePatchFiles } = await import("@pierre/diffs");
		if (reviews.get(cacheKey) !== request) return;
		const batches: WorkspaceFileSummary[][] = [];
		for (let index = 0; index < files.length; index += WORKSPACE_REVIEW_BATCH_SIZE) batches.push(files.slice(index, index + WORKSPACE_REVIEW_BATCH_SIZE));
		// An existing entry can be invalidated by a file edit without its summary
		// version changing. Skip only if every batch is still present and fresh.
		if (files.length && previous === request && batches.every((batch) => {
			const state = queryClient.getQueryState(sessionWorkspaceDiffsQueryKey(sessionId, target.scope, batch.map((file) => file.path), REVIEW_CONTEXT_LINES, ignoreWhitespace, target.workspaceVersion, target.selectionKey, hostId));
			return state?.data !== undefined && !state.isInvalidated;
		})) return;
		request = { token, sessionId, hostId };
		reviews.set(cacheKey, request);
		removeInvalidatedReviewQueries(queryClient, sessionId, target, hostId);
		// A speculative read takes one connection at a time. The renderer has
		// few to the daemon (its event streams hold most), and the view the user
		// opens next must not queue behind a guess.
		const responses: WorkspaceDiffsResponse[] = [];
		for (const batch of batches) {
			responses.push(await queryClient.fetchQuery({
				...sessionWorkspaceDiffsQueryOptions({
					contextLines: REVIEW_CONTEXT_LINES,
					paths: batch.map((file) => file.path),
					scope: target.scope,
					sessionId,
					workspaceVersion: target.workspaceVersion,
					commitShas: target.commitShas,
					view: target.view,
					hostId,
					ignoreWhitespace,
				}),
				// A prefetch never retries, as fetchQuery's own default.
				retry: false,
				staleTime: Infinity,
				gcTime: REVIEW_PREFETCH_GC_MS,
			}));
			if (reviews.get(cacheKey) !== request) return;
		}

		const filesByPath = new Map(files.map((file) => [file.path, file]));
		const endOfFile: { file: WorkspaceFileSummary; identity: string }[] = [];
		for (const response of responses) {
			for (const group of response.groups) {
				if (group.truncated || endOfFile.length >= REVIEW_PREFETCH_EOF_MAX) continue;
				const prefix = group.repository ? `${group.repository}/` : "";
				const parsed = parsePatchFiles(group.patch, `${target.workspaceVersion ?? ""}:${target.scope}:${group.patch.length}`, true).flatMap((entry) => entry.files);
				for (const metadata of parsed) {
					if (endOfFile.length >= REVIEW_PREFETCH_EOF_MAX) break;
					if (prefix && !metadata.name.startsWith(prefix)) metadata.name = prefix + metadata.name;
					if (prefix && metadata.prevName && !metadata.prevName.startsWith(prefix)) metadata.prevName = prefix + metadata.prevName;
					const file = filesByPath.get(metadata.name);
					if (!file || file.binary || file.size > REVIEW_PREFETCH_EOF_MAX_BYTES || !endsAtLastHunk(metadata)) continue;
					endOfFile.push({ file, identity: patchIdentity(metadata) });
				}
			}
		}

		// The read is the review pane's own query, so a pane that opens meanwhile
		// joins it instead of sending the same pair again. A failed read leaves
		// no data, and the pane reads that file itself when it mounts.
		for (const { file, identity } of endOfFile) {
			if (reviews.get(cacheKey) !== request) return;
			await queryClient.prefetchQuery({
				queryKey: filesReviewEndOfFileQueryKey(sessionId, target.scope, target.selectionKey, file.path, file.fileFingerprint ?? "", identity, hostId),
				queryFn: async ({ signal }) => {
					const read = { commitShas: target.commitShas, view: target.view, sessionId, path: file.path, scope: target.scope, workspaceVersion: target.workspaceVersion, hostId, signal };
					const [before, after] = await Promise.all([
						fetchWorkspaceFileRevision({ ...read, side: "before" }),
						fetchWorkspaceFileRevision({ ...read, side: "after" }),
					]);
					if (before.binary || after.binary || before.truncated || after.truncated) throw new AoError("FILES_REVIEW_END_OF_FILE_UNREADABLE", appI18n.t("files.error.loadFile"));
					return {
						oldFile: { name: file.previousPath || file.path, contents: before.content, cacheKey: before.revision },
						newFile: { name: file.path, contents: after.content, cacheKey: after.revision },
					};
				},
				retry: false,
				staleTime: Infinity,
				gcTime: REVIEW_PREFETCH_GC_MS,
			});
		}
	} catch {
		if (reviews.get(cacheKey) === request) reviews.delete(cacheKey);
	}
}

/** Shared by file, directory and passive-media reads: no live-worktree fallback. */
export function snapshotQuery(source: Extract<FilesSource, { kind: "snapshot" }>) {
	return { snapshot: true as const, ...source.view, commitShas: source.commitShas?.join(",") };
}

export function snapshotBlobUrl(base: string, sessionId: string, path: string, source: Extract<FilesSource, { kind: "snapshot" }>, side: "before" | "after" = "after") {
	const params = new URLSearchParams({ path, side });
	for (const [key, value] of Object.entries(snapshotQuery(source))) if (value !== undefined) params.set(key, String(value));
	return `${base.replace(/\/+$/, "")}/api/v1/sessions/${encodeURIComponent(sessionId)}/workspace/file/blob?${params}`;
}
