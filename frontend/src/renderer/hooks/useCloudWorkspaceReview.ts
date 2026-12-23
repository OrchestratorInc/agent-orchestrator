import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import type {
	CloudCpClient,
	CloudCpClientEvent,
	CloudCpFileReferenceResolveRequest,
	CloudCpWorkspaceCommitSelectionResponse,
	CloudCpWorkspaceHistoryResponse,
	CloudCpWorkspaceReviewDiffsRequest,
	CloudCpWorkspaceReviewFileQuery,
	CloudCpWorkspaceReviewResponse,
	CloudCpWorkspaceReviewRevisionQuery,
	CloudCpWorkspaceReviewScope,
	CloudCpWorkspaceReviewSearchQuery,
	CloudCpWorkspaceReviewView,
} from "../lib/cloud-cp";
import { AoError } from "../../../../packages/shared/telemetry/ao-error";
import { CloudCpError, joinWorkspaceRepositoryPath, splitWorkspaceRepositoryPath, WORKSPACE_REVIEW_PREPARING_CODE, workspaceRepositoryOf } from "../lib/cloud-cp";
import { FILE_REFERENCE_RESOLVE_UNSUPPORTED, type ChatFileReference, type FileAnnotationResolution } from "../../shared/chat-file-reference";
import { cloudWorkerReadRetry, cloudWorkerRequest, isCloudWorkerTimeout, recordCloudWorkspaceStartupEvent } from "../lib/cloud-worker-starting";
import { workspaceSelectionKey } from "../lib/files-review-selection";
import { cloudWorkspaceImageQueryKey } from "../components/chat/chat-image-source";
import { useCloudSessionEventListener } from "./useCloudSessionEvents";
import type { FilesReviewDataSource } from "./useFilesReviewSelection";
import {
	WorkspaceRequestError,
	type FilesBranchTarget,
	type WorkspaceBranches,
	type WorkspaceCommitSelection,
	type WorkspaceFilesResponse,
	type WorkspaceHistoryResponse,
	type WorkspaceViewParams,
} from "./useSessionWorkspaceFiles";
import { type PacedQuery, cloudPoll, cloudReadOnReturn, cloudReadsPaused } from "../lib/cloud-poll";

export const cloudWorkspaceReviewQueryKey = (baseUrl: string, orgId: string, sessionId: string) =>
	["cloud-workspace-review", baseUrl, orgId, sessionId] as const;

/**
 * The cache key prefix of one repository of a session: the session's own key
 * for the main repository, with the sibling's name added for a scoped client
 * (withWorkspaceRepository), so invalidating the session covers every repository.
 */
function repositoryKey(client: CloudCpClient, baseUrl: string, orgId: string, sessionId: string) {
	const repository = workspaceRepositoryOf(client);
	const key = cloudWorkspaceReviewQueryKey(baseUrl, orgId, sessionId);
	return repository ? [...key, `repository:${repository}`] as const : key;
}

/**
 * How often a visible summary is polled while it answers. A change in the
 * workspace reads it at once (invalidateCloudWorkspaceReviewEvent), so the
 * poll is a safety net.
 */
export const REVIEW_SUMMARY_POLL_MS = 30_000;
/** The longest wait between polls of a summary that keeps failing. */
export const REVIEW_SUMMARY_MAX_POLL_MS = 5 * 60_000;
/**
 * Failed polls in a row after which a summary stops polling: one session's
 * failing review (a worker answer the control plane times out on) kept
 * asking every few seconds for hours. It asks again when the person selects
 * Retry, the window regains focus, or the workspace reports a change.
 */
export const REVIEW_SUMMARY_MAX_FAILED_POLLS = 6;

type ReviewSummaryState = { status: string; errorUpdateCount: number };
type ReviewSummaryQuery = { state: ReviewSummaryState };

/**
 * Each summary query's error count when it last answered. It is keyed by the
 * TanStack Query instance that owns errorUpdateCount: a summary whose query was
 * garbage-collected (the panel closed past gcTime) comes back as a new
 * instance counting from 0, with no baseline left over from the old one.
 */
const reviewSummaryErrorsAtSuccess = new WeakMap<object, number>();

/**
 * How many polls of a summary have failed in a row: its errors since it last
 * answered (TanStack Query counts every failed fetch in errorUpdateCount). A
 * summary that never answered reads as pending again while it is refetched,
 * so only an answer ends the streak.
 */
export function reviewSummaryFailedPolls(query: ReviewSummaryQuery): number {
	const { state } = query;
	if (state.status === "success") {
		reviewSummaryErrorsAtSuccess.set(query, state.errorUpdateCount);
		return 0;
	}
	return Math.max(0, state.errorUpdateCount - (reviewSummaryErrorsAtSuccess.get(query) ?? 0));
}

/**
 * The summary's next poll, before cloudPoll paces it: every 30 s while it
 * answers; after a failure, 60 s doubling to 5 minutes; after
 * {@link REVIEW_SUMMARY_MAX_FAILED_POLLS} failures in a row, none until the
 * summary is asked for again.
 */
export function reviewSummaryPollInterval(failedPolls: number): number | false {
	if (failedPolls <= 0) return REVIEW_SUMMARY_POLL_MS;
	if (failedPolls >= REVIEW_SUMMARY_MAX_FAILED_POLLS) return false;
	return Math.min(REVIEW_SUMMARY_POLL_MS * 2 ** failedPolls, REVIEW_SUMMARY_MAX_POLL_MS);
}

/**
 * Whether a summary stopped polling after failing too many times in a row (the
 * panel offers Retry). query is the summary's Query in the cache; none (not
 * created yet, or collected) has not failed.
 */
export function reviewSummaryPollingStopped(query: ReviewSummaryQuery | undefined): boolean {
	return query !== undefined && reviewSummaryPollInterval(reviewSummaryFailedPolls(query)) === false;
}

/**
 * A timeout from the control plane waiting on the worker (504, WORKER_TIMEOUT,
 * TRANSPORT_TIMEOUT) is not asked again within the same poll: each try waits
 * out the control plane's whole timeout, and the poll's own backoff spaces
 * the next one. So is a summary the control plane is still preparing
 * (WORKSPACE_REVIEW_PREPARING), which comes after that wait and which the
 * client has already asked again after its Retry-After.
 */
export function cloudWorkspaceReviewSummaryRetry(failureCount: number, error: Error): boolean {
	if (isCloudWorkerTimeout(error)) return false;
	if (error instanceof CloudCpError && error.code === WORKSPACE_REVIEW_PREPARING_CODE) return false;
	return cloudWorkspaceReviewRetry(failureCount, error);
}

/**
 * The summary's retry options: a workspace read's (cloudWorkerReadRetry), but
 * a timeout is not asked again within the poll even while cloudWorkerRequest
 * reads it as a starting worker (the first three in a row), which the shared
 * options would retry before cloudWorkspaceReviewSummaryRetry is asked. The
 * control plane's explicit starting answer (WORKER_STARTING) is still waited
 * out and asked again.
 */
function cloudWorkspaceReviewSummaryReadRetry(orgId: string, sessionId: string) {
	const read = cloudWorkerReadRetry(orgId, sessionId, cloudWorkspaceReviewSummaryRetry);
	return {
		...read,
		retry: (failureCount: number, error: Error) => !isCloudWorkerTimeout(error) && read.retry(failureCount, error),
	};
}

/** A view's part of a cache key, with its fence and picked SHAs; empty without a view. */
function viewKey(view: CloudCpWorkspaceReviewView | undefined): readonly string[] {
	return view && (view.branch || view.prNumber) ? ["view", workspaceSelectionKey(view, view.commitShas ?? [])] : [];
}

/** The view fields of a review request; none without a view. */
function viewFields(view: CloudCpWorkspaceReviewView | undefined): CloudCpWorkspaceReviewView {
	if (!view || !(view.branch || view.prNumber)) return {};
	return {
		branch: view.branch, prNumber: view.prNumber, sourceUrl: view.sourceUrl,
		expectedTipSha: view.expectedTipSha, expectedBaseSha: view.expectedBaseSha, commitShas: view.commitShas ? [...view.commitShas] : undefined,
	};
}

/**
 * A review view as the Cloud routes take it. The branch menu names a remote
 * branch `refs/remotes/origin/<name>`, as the daemon reads it; the Cloud routes
 * take `origin/<name>`.
 */
export function cloudWorkspaceView(view: WorkspaceViewParams | undefined, commitShas?: readonly string[]): CloudCpWorkspaceReviewView | undefined {
	if (!view || !(view.branch || view.prNumber)) return undefined;
	return {
		...(view.branch ? { branch: view.branch.replace(/^refs\/remotes\//, "") } : {}),
		...(view.prNumber ? { prNumber: view.prNumber, sourceUrl: view.sourceUrl } : {}),
		expectedTipSha: view.expectedTipSha,
		expectedBaseSha: view.expectedBaseSha,
		...(commitShas ? { commitShas: [...commitShas] } : {}),
	};
}

export function cloudWorkspaceReviewSummaryQueryOptions(args: {
	client: CloudCpClient;
	baseUrl: string;
	orgId: string;
	sessionId: string;
	enabled?: boolean;
	visible?: boolean;
}) {
	const { client, baseUrl, orgId, sessionId } = args;
	return {
		queryKey: [...repositoryKey(client, baseUrl, orgId, sessionId), "summary"] as const,
		// The summary is the session's first workspace read, so its answer tells
		// every other read whether the worker is still preparing the workspace.
		queryFn: () => cloudWorkerRequest(orgId, sessionId, () => client.getWorkspaceReview(orgId, sessionId)),
		enabled: args.enabled ?? true,
		// A summary that keeps failing backs off, then stops until it is asked
		// for again (reviewSummaryPollInterval).
		refetchInterval: args.visible === false
			? false as const
			: (query: ReviewSummaryQuery & PacedQuery) => cloudPoll(query, reviewSummaryPollInterval(reviewSummaryFailedPolls(query))),
		// A summary that stopped polling asks again when the window regains
		// focus, so a worker that recovered meanwhile shows up without a
		// Retry. The app's queries do not refetch on focus otherwise, and a
		// summary still polled has no need to.
		refetchOnWindowFocus: (query: ReviewSummaryQuery) => reviewSummaryPollingStopped(query),
		// A worker still preparing its workspace is asked again after its
		// Retry-After (or a growing wait) while the panel keeps loading, not
		// every poll, for as long as the session's starting budget lasts
		// (cloud-worker-starting). A timeout waits for the next poll.
		...cloudWorkspaceReviewSummaryReadRetry(orgId, sessionId),
	};
}

export function cloudWorkspaceReviewTreeQueryOptions(args: {
	client: CloudCpClient;
	baseUrl: string;
	orgId: string;
	sessionId: string;
	path?: string;
	/** False while the session's workspace cannot answer (useCloudWorkspaceReady): what was read before stays. */
	enabled?: boolean;
}) {
	return {
		queryKey: [...repositoryKey(args.client, args.baseUrl, args.orgId, args.sessionId), "tree", args.path ?? ""] as const,
		queryFn: () => cloudWorkerRequest(args.orgId, args.sessionId, () => args.client.getWorkspaceReviewTree(args.orgId, args.sessionId, args.path)),
		enabled: args.enabled ?? true,
		...cloudWorkerReadRetry(args.orgId, args.sessionId, cloudWorkspaceReviewRetry),
	};
}

export function cloudWorkspaceReviewSearchQueryOptions(args: {
	client: CloudCpClient;
	baseUrl: string;
	orgId: string;
	sessionId: string;
	query: CloudCpWorkspaceReviewSearchQuery;
	/** False while the session's workspace cannot answer (useCloudWorkspaceReady): what was read before stays. */
	enabled?: boolean;
}) {
	return {
		queryKey: [...repositoryKey(args.client, args.baseUrl, args.orgId, args.sessionId), "search", args.query.query, args.query.cursor ?? "", args.query.limit ?? 50] as const,
		queryFn: ({ signal }: { signal?: AbortSignal } = {}) =>
			cloudWorkerRequest(args.orgId, args.sessionId, () => args.client.searchWorkspaceReview(args.orgId, args.sessionId, args.query, { signal })),
		enabled: args.enabled ?? true,
		...cloudWorkerReadRetry(args.orgId, args.sessionId, cloudWorkspaceReviewRetry),
	};
}

export function cloudWorkspaceReviewFileQueryOptions(args: {
	client: CloudCpClient;
	baseUrl: string;
	orgId: string;
	sessionId: string;
	path: string;
	scope?: CloudCpWorkspaceReviewScope;
	commitSha?: string;
	/** Reads the file from another branch or a PR (and its picked commits) instead of the worktree. */
	view?: CloudCpWorkspaceReviewView;
	/** False while the session's workspace cannot answer (useCloudWorkspaceReady): what was read before stays. */
	enabled?: boolean;
}) {
	const query: CloudCpWorkspaceReviewFileQuery = { path: args.path, scope: args.scope, commitSha: args.commitSha, ...viewFields(args.view) };
	return {
		queryKey: [...repositoryKey(args.client, args.baseUrl, args.orgId, args.sessionId), "file", args.scope ?? "combined", args.commitSha ?? "", args.path, ...viewKey(args.view)] as const,
		queryFn: () => cloudWorkerRequest(args.orgId, args.sessionId, () => args.client.getWorkspaceReviewFile(args.orgId, args.sessionId, query)),
		enabled: args.enabled ?? true,
		...cloudWorkerReadRetry(args.orgId, args.sessionId, cloudWorkspaceReviewRetry),
	};
}

export function cloudWorkspaceReviewDiffsQueryOptions(args: {
	client: CloudCpClient;
	baseUrl: string;
	orgId: string;
	sessionId: string;
	paths: readonly string[];
	scope: CloudCpWorkspaceReviewScope;
	contextLines?: number;
	ignoreWhitespace?: boolean;
	workspaceVersion?: string;
	commitSha?: string;
	/** Diffs another branch or a PR (and its picked commits) instead of the worktree. */
	view?: CloudCpWorkspaceReviewView;
	/** False while the session's workspace cannot answer (useCloudWorkspaceReady): what was read before stays. */
	enabled?: boolean;
}) {
	const body: CloudCpWorkspaceReviewDiffsRequest = {
		scope: args.scope,
		paths: [...args.paths],
		contextLines: args.contextLines ?? 3,
		ignoreWhitespace: args.ignoreWhitespace ?? false,
		workspaceVersion: args.workspaceVersion,
		commitSha: args.commitSha,
		...viewFields(args.view),
	};
	return {
		queryKey: [
			...repositoryKey(args.client, args.baseUrl, args.orgId, args.sessionId), "diffs", args.scope,
			args.commitSha ?? "", [...args.paths], body.contextLines, body.ignoreWhitespace, args.workspaceVersion ?? "", ...viewKey(args.view),
		] as const,
		queryFn: () => cloudWorkerRequest(args.orgId, args.sessionId, () => args.client.getWorkspaceReviewDiffs(args.orgId, args.sessionId, body)),
		enabled: args.enabled ?? true,
		...cloudWorkerReadRetry(args.orgId, args.sessionId, cloudWorkspaceReviewRetry),
	};
}

export function cloudWorkspaceReviewRevisionQueryOptions(args: {
	client: CloudCpClient;
	baseUrl: string;
	orgId: string;
	sessionId: string;
	query: CloudCpWorkspaceReviewRevisionQuery;
	/** False while the session's workspace cannot answer (useCloudWorkspaceReady): what was read before stays. */
	enabled?: boolean;
}) {
	return {
		queryKey: [
			...repositoryKey(args.client, args.baseUrl, args.orgId, args.sessionId), "revision", args.query.scope ?? "combined",
			args.query.commitSha ?? "", args.query.side ?? "after", args.query.path, args.query.workspaceVersion ?? "", args.query.expectedRevision ?? "",
			...viewKey(args.query),
		] as const,
		queryFn: () => cloudWorkerRequest(args.orgId, args.sessionId, () => args.client.getWorkspaceReviewRevision(args.orgId, args.sessionId, args.query)),
		enabled: args.enabled ?? true,
		...cloudWorkerReadRetry(args.orgId, args.sessionId, cloudWorkspaceReviewRetry),
	};
}

/** A worker that predates views (501), or a control plane without the route (404). */
export function isWorkspaceViewUnsupported(error: unknown): boolean {
	return error instanceof CloudCpError && (error.status === 501 || error.status === 404);
}

function workspaceRequestError(error: unknown, fallback: string): WorkspaceRequestError {
	if (error instanceof WorkspaceRequestError) return error;
	if (error instanceof CloudCpError) return new WorkspaceRequestError(error.message || fallback, error.code, error.status);
	return new WorkspaceRequestError(error instanceof Error && error.message ? error.message : fallback);
}

/** A view read answers the same again for any 4xx and for an unsupported worker, so only other failures retry. */
function cloudViewRetry(failureCount: number, error: Error): boolean {
	const status = error instanceof WorkspaceRequestError || error instanceof CloudCpError ? error.status : undefined;
	return failureCount < 2 && !(status !== undefined && ((status >= 400 && status < 500) || status === 501));
}

function cloudHistory(sessionId: string, data: CloudCpWorkspaceHistoryResponse): WorkspaceHistoryResponse {
	return {
		sessionId,
		// A Cloud file row's status is a superset of the daemon's; the Cloud review renders it as is.
		commits: data.commits as unknown as WorkspaceHistoryResponse["commits"],
		commitsTruncated: data.commitsTruncated,
		rangeSummary: data.rangeSummary,
		view: { kind: data.view.kind, name: data.view.name, tipSha: data.view.tipSha, baseSha: data.view.baseSha || undefined, baseRef: data.view.baseRef, rangeMode: data.view.rangeMode },
	};
}

function cloudCommitSelection(sessionId: string, data: CloudCpWorkspaceCommitSelectionResponse): WorkspaceCommitSelection {
	const conflict = typeof data.conflict === "string"
		? { commitSha: /^[0-9a-f]{7,64}$/i.test(data.conflict) ? data.conflict : "", paths: [], reason: "conflict" as const }
		: data.conflict;
	return {
		sessionId,
		tipSha: data.tipSha,
		baseSha: data.baseSha,
		contiguous: data.contiguous,
		combinable: data.combinable,
		// Picks that do not combine always name why, so the review explains it.
		conflict: conflict ?? (data.combinable ? undefined : { commitSha: "", paths: [], reason: "conflict" }),
		files: data.files as unknown as WorkspaceCommitSelection["files"],
		summary: data.summary,
		truncated: data.truncated,
	};
}

/**
 * A Cloud review summary as the Files review's checked-out manifest, which
 * the branch and changes selection reads. Uncommitted is the working scopes
 * together, as Cloud shows them.
 */
export function cloudFilesManifest(data: CloudCpWorkspaceReviewResponse, sessionId: string): WorkspaceFilesResponse {
	const seen = new Set<string>();
	const uncommitted = [...data.sections.unstaged, ...data.sections.staged, ...data.sections.untracked].filter((file) => !seen.has(file.path) && Boolean(seen.add(file.path)));
	// A Cloud file row's status is a superset of the daemon's; the Cloud review renders it as is.
	const rows = (files: readonly unknown[]) => files as WorkspaceFilesResponse["files"];
	return {
		sessionId,
		workspaceVersion: data.workspaceVersion,
		compareBaseRef: data.compareBaseRef,
		compareBaseSha: data.compareBaseSha,
		compareMode: data.compareMode,
		files: rows(data.files),
		commits: data.commits as unknown as WorkspaceFilesResponse["commits"],
		summary: data.summary,
		truncated: data.truncated,
		sections: { uncommitted: rows(uncommitted), committed: rows(data.sections.committed), staged: rows(data.sections.staged), unstaged: rows(data.sections.unstaged), untracked: rows(data.sections.untracked) },
	};
}

/** Reads another branch's or a PR's history again once its tip or base moved, as the branch list does. */
export function invalidateCloudWorkspaceViews(queryClient: QueryClient, client: CloudCpClient, baseUrl: string, orgId: string, sessionId: string): void {
	const key = repositoryKey(client, baseUrl, orgId, sessionId);
	void queryClient.invalidateQueries({ queryKey: [...key, "branches"] });
	void queryClient.invalidateQueries({ queryKey: [...key, "history"] });
}

/**
 * The Files review's branches, histories and commit selections from a Cloud
 * session (one repository of it: a scoped client reads a sibling's). A worker
 * without views lists no branches, so the branch menu stays hidden.
 */
export function cloudFilesReviewDataSource({ client, baseUrl, orgId, sessionId }: { client: CloudCpClient; baseUrl: string; orgId: string; sessionId: string }): FilesReviewDataSource {
	const key = repositoryKey(client, baseUrl, orgId, sessionId);
	const history = (errorMessage: string, branch: FilesBranchTarget) => {
		const query = branch.kind === "branch" ? { branch: branch.name.replace(/^refs\/remotes\//, "") }
			: branch.kind === "pull_request" ? { prNumber: branch.number, sourceUrl: branch.url || undefined }
			: undefined;
		return {
			queryKey: branch.kind === "branch" ? [...key, "history", "branch", branch.name, branch.tipSha ?? ""]
				: branch.kind === "pull_request" ? [...key, "history", "pr", branch.url || `#${branch.number}`, branch.tipSha ?? ""]
				: [...key, "history", "checked_out"],
			queryFn: async () => {
				// The checked-out branch's commits come with the review summary.
				if (!query) throw new WorkspaceRequestError(errorMessage);
				try {
					return cloudHistory(sessionId, await client.getWorkspaceHistory(orgId, sessionId, query));
				} catch (error) {
					throw workspaceRequestError(error, errorMessage);
				}
			},
			staleTime: Infinity,
			retry: cloudViewRetry,
		};
	};
	return {
		checkedOutHistory: false,
		branches: (errorMessage) => ({
			queryKey: [...key, "branches"],
			queryFn: async (): Promise<WorkspaceBranches> => {
				try {
					const data = await client.getWorkspaceBranches(orgId, sessionId);
					return { sessionId, supported: data.supported, truncated: data.truncated, defaultBranch: data.defaultBranch, branches: data.branches };
				} catch (error) {
					if (isWorkspaceViewUnsupported(error)) return { sessionId, supported: false, truncated: false, branches: [] };
					throw workspaceRequestError(error, errorMessage);
				}
			},
			staleTime: 15_000,
			retry: cloudViewRetry,
		}),
		history,
		commitSelection: ({ commitShas, errorMessage, selectionKey, view, workspaceVersion }) => ({
			queryKey: [...key, "history-selection", selectionKey, workspaceVersion ?? ""],
			queryFn: async () => {
				try {
					const body = { ...cloudWorkspaceView(view), commitShas: [...commitShas], workspaceVersion };
					return cloudCommitSelection(sessionId, await client.getWorkspaceCommitSelection(orgId, sessionId, body));
				} catch (error) {
					throw workspaceRequestError(error, errorMessage);
				}
			},
			staleTime: Infinity,
			retry: cloudViewRetry,
		}),
		invalidateViews: (queryClient) => invalidateCloudWorkspaceViews(queryClient, client, baseUrl, orgId, sessionId),
	};
}

/** The cache key prefix of a Cloud session's chat file reference resolutions. */
export const cloudFileReferenceQueryKey = (baseUrl: string, orgId: string, sessionId: string) =>
	["file-annotation-source", "cloud", baseUrl, orgId, sessionId] as const;

/**
 * At most this many of one chat's chips resolve at once. Each resolution is a
 * worker request, and the control plane admits only a few outstanding ones
 * per session, shared with the Files review, so a chat with many chips must
 * not take them all: the others wait their turn, as a browser queues requests
 * past its per-host connection limit.
 */
export const MAX_CONCURRENT_FILE_REFERENCE_RESOLVES = 2;

/** Runs at most `max` tasks at once; the rest wait in order, and one aborted while waiting never runs. */
export function concurrencyLimit(max: number) {
	let active = 0;
	const waiting: Array<() => void> = [];
	// A finished task hands its slot to the next waiting one.
	const release = () => {
		const next = waiting.shift();
		if (next) next();
		else active -= 1;
	};
	return async <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> => {
		if (active < max) active += 1;
		else {
			await new Promise<void>((resolve, reject) => {
				const start = () => {
					signal?.removeEventListener("abort", abort);
					resolve();
				};
				const abort = () => {
					const index = waiting.indexOf(start);
					if (index >= 0) waiting.splice(index, 1);
					reject(signal?.reason ?? new DOMException("Aborted", "AbortError"));
				};
				if (signal?.aborted) return abort();
				signal?.addEventListener("abort", abort, { once: true });
				waiting.push(start);
			});
		}
		try {
			return await task();
		} finally {
			release();
		}
	};
}

/**
 * Resolves a sent chat file reference through the control plane. A sibling
 * repository's `../<repository>/<path>` names that repository. The first 501
 * (or 404) marks the route unsupported for `unsupported`, so later chips do
 * not ask again.
 */
export function resolveCloudFileReference(client: CloudCpClient, orgId: string, unsupported: { current: boolean }) {
	const limit = concurrencyLimit(MAX_CONCURRENT_FILE_REFERENCE_RESOLVES);
	return async (reference: ChatFileReference, signal?: AbortSignal): Promise<FileAnnotationResolution> => {
		if (unsupported.current) throw new AoError(FILE_REFERENCE_RESOLVE_UNSUPPORTED, FILE_REFERENCE_RESOLVE_UNSUPPORTED);
		const target = splitWorkspaceRepositoryPath(reference.path);
		const previous = reference.previousPath ? splitWorkspaceRepositoryPath(reference.previousPath) : undefined;
		const { hostId: _hostId, ...portable } = reference;
		const body: CloudCpFileReferenceResolveRequest = {
			...portable,
			path: target.path,
			...(previous ? { previousPath: previous.path } : {}),
			...(target.repository ? { repository: target.repository } : {}),
		};
		try {
			const resolution = await limit(async () => {
				// A chip that waited its turn behind the first 501 does not ask again.
				if (unsupported.current) throw new AoError(FILE_REFERENCE_RESOLVE_UNSUPPORTED, FILE_REFERENCE_RESOLVE_UNSUPPORTED);
				try {
					return await client.resolveFileReference(orgId, reference.sessionId, body, { signal });
				} catch (error) {
					// Marked before this read hands its turn to the next chip.
					if (!signal?.aborted && isWorkspaceViewUnsupported(error)) unsupported.current = true;
					throw error;
				}
			}, signal);
			// The answer names the path inside the repository; the views address it as the reference did.
			return target.repository && resolution.path ? { ...resolution, path: joinWorkspaceRepositoryPath(target.repository, resolution.path) } : resolution;
		} catch (error) {
			// A chip that went away (or a newer read) cancelled this one.
			if (signal?.aborted) throw error;
			if (error instanceof AoError && error.code === FILE_REFERENCE_RESOLVE_UNSUPPORTED) throw error;
			if (isWorkspaceViewUnsupported(error)) {
				unsupported.current = true;
				throw new AoError(FILE_REFERENCE_RESOLVE_UNSUPPORTED, FILE_REFERENCE_RESOLVE_UNSUPPORTED);
			}
			if (error instanceof CloudCpError && error.status === 400) throw new AoError("CHAT_FILE_REFERENCE_INVALID", "CHAT_FILE_REFERENCE_INVALID");
			const code = error instanceof CloudCpError && error.code ? error.code : "FILE_REFERENCE_CHECK_FAILED";
			throw new AoError(code, code, { cause: error });
		}
	};
}

export function cloudWorkspaceReviewRetry(failureCount: number, error: Error): boolean {
	if (error instanceof CloudCpError && error.status === 409) return false;
	return failureCount < 2;
}

/** Events a session's change totals were read again for; every view hears the same event object (session-events-hub). */
const summaryEventsRead = new WeakSet<CloudCpClientEvent>();
/** What changes a session's change totals: its workspace changed, or a turn ended (the agent's edits are in). */
const SUMMARY_EVENTS = new Set(["workspace.changed", "chat.turn_completed", "chat.turn_interrupted", "chat.turn_aborted"]);

export async function invalidateCloudWorkspaceReviewEvent(
	queryClient: QueryClient,
	queryKey: ReturnType<typeof cloudWorkspaceReviewQueryKey>,
	event: CloudCpClientEvent,
): Promise<void> {
	if (event.type === "worker.connected" || event.type === "worker.ready") {
		// A branch or PR read answered WORKER_UNAVAILABLE while the worker was
		// away is not retried (a 4xx) and a history never goes stale, so read
		// them again once the worker is back, in every repository of the session.
		// A history that loaded is keyed by its tip and can't be stale, so only
		// a failed one is read again: a big PR's git log is not rerun on every
		// pause and resume.
		await queryClient.invalidateQueries({
			queryKey,
			predicate: (query) => {
				const rest = query.queryKey.slice(queryKey.length);
				const part = typeof rest[0] === "string" && rest[0].startsWith("repository:") ? rest[1] : rest[0];
				return part === "branches" || (part === "history" && query.state.status === "error");
			},
		});
		return;
	}
	if (event.type !== "workspace.changed") return;
	// The change totals are read once per event (refreshCloudWorkspaceSummaryEvent).
	const summaryRead = summaryEventsRead.has(event);
	summaryEventsRead.add(event);
	await queryClient.invalidateQueries(summaryRead ? { queryKey, predicate: (query) => query.queryKey.at(-1) !== "summary" } : { queryKey });
}

/**
 * Reads a session's change totals (the summary queries under `queryKey`) again
 * when its event stream says they may have changed, once per event however
 * many views listen. The session list's stream does not carry these: a
 * workspace change moves the organization's list version at most once a minute.
 * While nobody can see the app they are only marked as changed, and read once
 * when someone is back (cloudReadOnReturn).
 */
export async function refreshCloudWorkspaceSummaryEvent(
	queryClient: QueryClient,
	queryKey: ReturnType<typeof cloudWorkspaceReviewQueryKey>,
	event: CloudCpClientEvent,
): Promise<void> {
	if (!SUMMARY_EVENTS.has(event.type) || summaryEventsRead.has(event)) return;
	summaryEventsRead.add(event);
	const totals = { queryKey, predicate: (query: { queryKey: readonly unknown[] }) => query.queryKey.at(-1) === "summary" };
	const paused = cloudReadsPaused();
	if (paused) for (const query of queryClient.getQueryCache().findAll(totals)) cloudReadOnReturn(query);
	await queryClient.invalidateQueries({ ...totals, refetchType: paused ? "none" : "active" });
}

/**
 * Keeps a session's change totals current from its shared event stream
 * (refreshCloudWorkspaceSummaryEvent); their poll is the fallback.
 */
export function useCloudWorkspaceSummaryEvents(args: { baseUrl: string; orgId?: string; sessionId: string; enabled: boolean }): void {
	const queryClient = useQueryClient();
	useCloudSessionEventListener({
		baseUrl: args.baseUrl,
		orgId: args.orgId,
		sessionId: args.sessionId,
		enabled: args.enabled,
		onEvent: (event) => {
			if (args.orgId) void refreshCloudWorkspaceSummaryEvent(queryClient, cloudWorkspaceReviewQueryKey(args.baseUrl, args.orgId, args.sessionId), event);
		},
	});
}

/**
 * Reads a Cloud chat's chips again when what they resolve against may have
 * changed: the workspace changed (lines may have moved), or the session's
 * worker came back (a chip of a session that was not running resolved as
 * unavailable). A read still running started before the event, so it is
 * replaced by one that starts after it.
 */
export async function invalidateCloudFileReferences(queryClient: QueryClient, baseUrl: string, orgId: string, sessionId: string, event: CloudCpClientEvent, unsupported?: { current: boolean }): Promise<void> {
	if (event.type !== "workspace.changed" && event.type !== "worker.connected" && event.type !== "worker.ready") return;
	// A replacement worker may resolve chips the one before it refused.
	if (unsupported && event.type !== "workspace.changed") unsupported.current = false;
	await queryClient.invalidateQueries({ queryKey: cloudFileReferenceQueryKey(baseUrl, orgId, sessionId) });
	// A rewritten image draws its new bytes; one that was missing may exist now.
	// A first read still running started before the change, and an invalidation
	// would keep its answer (it has no data to refetch over), so it is cancelled first.
	if (event.type === "workspace.changed") {
		const images = cloudWorkspaceImageQueryKey(baseUrl, orgId, sessionId);
		await queryClient.cancelQueries({ queryKey: images, predicate: (query) => query.state.data === undefined && query.state.fetchStatus === "fetching" });
		await queryClient.invalidateQueries({ queryKey: images });
	}
}

/** Keeps a Cloud chat's chips current (invalidateCloudFileReferences). */
export function useCloudFileReferenceEvents(args: { baseUrl: string; orgId?: string; sessionId: string; enabled: boolean; unsupported?: { current: boolean } }): void {
	const queryClient = useQueryClient();
	useCloudSessionEventListener({
		baseUrl: args.baseUrl,
		orgId: args.orgId,
		sessionId: args.sessionId,
		enabled: args.enabled,
		onEvent: (event) => {
			if (args.orgId) void invalidateCloudFileReferences(queryClient, args.baseUrl, args.orgId, args.sessionId, event, args.unsupported);
		},
	});
}

export function useCloudWorkspaceReviewEvents(args: {
	baseUrl: string;
	orgId?: string;
	sessionId: string;
	enabled: boolean;
}): void {
	const queryClient = useQueryClient();
	useCloudSessionEventListener({
		baseUrl: args.baseUrl,
		orgId: args.orgId,
		sessionId: args.sessionId,
		enabled: args.enabled,
		onEvent: (event) => {
			if (!args.orgId) return;
			recordCloudWorkspaceStartupEvent(args.orgId, args.sessionId, event);
			void invalidateCloudWorkspaceReviewEvent(queryClient, cloudWorkspaceReviewQueryKey(args.baseUrl, args.orgId, args.sessionId), event);
		},
	});
}
