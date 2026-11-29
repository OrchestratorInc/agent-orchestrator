import { type QueryClient, hashKey, useQueryClient } from "@tanstack/react-query";
import type {
	CloudCpClient,
	CloudCpClientEvent,
	CloudCpWorkspaceReviewDiffsRequest,
	CloudCpWorkspaceReviewFileQuery,
	CloudCpWorkspaceReviewRevisionQuery,
	CloudCpWorkspaceReviewScope,
	CloudCpWorkspaceReviewSearchQuery,
} from "../lib/cloud-cp";
import { CloudCpError, workspaceRepositoryOf } from "../lib/cloud-cp";
import { cloudWorkerReadRetry, cloudWorkerRequest, recordCloudWorkspaceStartupEvent } from "../lib/cloud-worker-starting";
import { useCloudSessionEventListener } from "./useCloudSessionEvents";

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

/** How often a visible summary is polled while it answers. */
export const REVIEW_SUMMARY_POLL_MS = 5_000;
/** The longest wait between polls of a summary that keeps failing. */
export const REVIEW_SUMMARY_MAX_POLL_MS = 5 * 60_000;
/**
 * Failed polls in a row after which a summary stops polling: one session's
 * failing review (a worker answer the control plane times out on) kept
 * asking every few seconds for hours. It asks again when the person selects
 * Retry, the window regains focus, or the workspace reports a change.
 */
export const REVIEW_SUMMARY_MAX_FAILED_POLLS = 6;

/** Each summary's error count when it last answered, by query hash. */
const reviewSummaryErrorsAtSuccess = new Map<string, number>();

type ReviewSummaryState = { status: string; errorUpdateCount: number };

/**
 * How many polls of a summary have failed in a row: its errors since it last
 * answered (TanStack Query counts every failed fetch in errorUpdateCount). A
 * summary that never answered reads as pending again while it is refetched,
 * so only an answer ends the streak.
 */
export function reviewSummaryFailedPolls(queryHash: string, state: ReviewSummaryState): number {
	if (state.status === "success") {
		reviewSummaryErrorsAtSuccess.set(queryHash, state.errorUpdateCount);
		return 0;
	}
	return state.errorUpdateCount - (reviewSummaryErrorsAtSuccess.get(queryHash) ?? 0);
}

/**
 * The summary's next poll: every 5 s while it answers; after a failure, 10 s
 * doubling to 5 minutes; after {@link REVIEW_SUMMARY_MAX_FAILED_POLLS} failures
 * in a row, none until the summary is asked for again.
 */
export function reviewSummaryPollInterval(failedPolls: number): number | false {
	if (failedPolls <= 0) return REVIEW_SUMMARY_POLL_MS;
	if (failedPolls >= REVIEW_SUMMARY_MAX_FAILED_POLLS) return false;
	return Math.min(REVIEW_SUMMARY_POLL_MS * 2 ** failedPolls, REVIEW_SUMMARY_MAX_POLL_MS);
}

/** Whether a summary stopped polling after failing too many times in a row (the panel offers Retry). */
export function reviewSummaryPollingStopped(queryKey: readonly unknown[], state: ReviewSummaryState): boolean {
	return reviewSummaryPollInterval(reviewSummaryFailedPolls(hashKey(queryKey), state)) === false;
}

/**
 * A timeout from the control plane waiting on the worker (504, WORKER_TIMEOUT,
 * TRANSPORT_TIMEOUT) is not asked again within the same poll: each try waits
 * out the control plane's whole timeout, and the poll's own backoff spaces
 * the next one.
 */
export function cloudWorkspaceReviewSummaryRetry(failureCount: number, error: Error): boolean {
	if (error instanceof CloudCpError && (error.status === 504 || error.code === "WORKER_TIMEOUT" || error.code === "TRANSPORT_TIMEOUT")) return false;
	return cloudWorkspaceReviewRetry(failureCount, error);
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
			: (query: { queryHash: string; state: ReviewSummaryState }) => reviewSummaryPollInterval(reviewSummaryFailedPolls(query.queryHash, query.state)),
		// A worker still preparing its workspace is asked again after its
		// Retry-After (or a growing wait) while the panel keeps loading, not
		// every poll, for as long as the session's starting budget lasts
		// (cloud-worker-starting).
		...cloudWorkerReadRetry(orgId, sessionId, cloudWorkspaceReviewSummaryRetry),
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
	/** False while the session's workspace cannot answer (useCloudWorkspaceReady): what was read before stays. */
	enabled?: boolean;
}) {
	const query: CloudCpWorkspaceReviewFileQuery = { path: args.path, scope: args.scope, commitSha: args.commitSha };
	return {
		queryKey: [...repositoryKey(args.client, args.baseUrl, args.orgId, args.sessionId), "file", args.scope ?? "combined", args.commitSha ?? "", args.path] as const,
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
	};
	return {
		queryKey: [
			...repositoryKey(args.client, args.baseUrl, args.orgId, args.sessionId), "diffs", args.scope,
			args.commitSha ?? "", [...args.paths], body.contextLines, body.ignoreWhitespace, args.workspaceVersion ?? "",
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
		] as const,
		queryFn: () => cloudWorkerRequest(args.orgId, args.sessionId, () => args.client.getWorkspaceReviewRevision(args.orgId, args.sessionId, args.query)),
		enabled: args.enabled ?? true,
		...cloudWorkerReadRetry(args.orgId, args.sessionId, cloudWorkspaceReviewRetry),
	};
}

export function cloudWorkspaceReviewRetry(failureCount: number, error: Error): boolean {
	if (error instanceof CloudCpError && error.status === 409) return false;
	return failureCount < 2;
}

export async function invalidateCloudWorkspaceReviewEvent(
	queryClient: QueryClient,
	queryKey: ReturnType<typeof cloudWorkspaceReviewQueryKey>,
	event: CloudCpClientEvent,
): Promise<void> {
	if (event.type !== "workspace.changed") return;
	await queryClient.invalidateQueries({ queryKey });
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
