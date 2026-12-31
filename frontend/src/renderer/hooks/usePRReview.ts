import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo } from "react";
import { ALL_COMMITS, buildReviewTarget, commitSelectionRequest, type CommitSelectionRequest } from "../lib/files-review-selection";
import { sessionUiKey } from "../lib/hosts";
import type { SessionPRSummary } from "./useSessionScmSummary";
import {
	clearMissingWorkspace,
	prefetchReviewTargetDiffs,
	sessionWorkspaceCommitSelectionQueryOptions,
	sessionWorkspaceHistoryQueryOptions,
	workspaceErrorCode,
	type FilesBranchTarget,
	type ReviewTarget,
	type WorkspaceHistoryResponse,
} from "./useSessionWorkspaceFiles";

const PREFETCH_GC_MS = 30 * 60 * 1000;

type PRReviewPR = Pick<SessionPRSummary, "headSha" | "number" | "sourceBranch" | "url">;

/**
 * The PR's review pick: every commit of the PR against its own base. The PR's
 * head keys its history, so a push to the PR reads it again (the daemon reads
 * the PR's recorded head, never a local branch that carries it).
 */
export function prReviewBranch(pr: PRReviewPR): FilesBranchTarget {
	return { kind: "pull_request", number: pr.number, url: pr.url, branch: pr.sourceBranch, tipSha: pr.headSha || undefined };
}

/** An older daemon ignores the PR and reads the worktree's history, which would show the session's own changes under the PR's name. */
function isPRHistory(history: WorkspaceHistoryResponse | undefined): history is WorkspaceHistoryResponse {
	return history?.view?.kind === "pull_request";
}

function selectionOptions(sessionId: string, hostId: string | undefined, errorMessage: string, request: CommitSelectionRequest | undefined) {
	return sessionWorkspaceCommitSelectionQueryOptions({ commitShas: request?.commitShas ?? [], errorMessage, hostId, selectionKey: request?.selectionKey ?? "", sessionId, view: request?.view });
}

/**
 * The review target of one PR's Files tab. It reads only the PR's history and
 * its combined files, never the session's worktree manifest or branch list,
 * so it waits on nothing the PR doesn't need. Its keys are the Files review's
 * own, so the prefetch below and the review share every read.
 */
export function usePRReview({ errorMessage, hostId, pr, sessionId }: { errorMessage: string; hostId?: string; pr: PRReviewPR; sessionId: string }): {
	target: ReviewTarget;
	/** The daemon can't read PRs, so it has no PR files to show. */
	unsupported: boolean;
	retry: () => void;
} {
	const queryClient = useQueryClient();
	const branch = useMemo(() => prReviewBranch(pr), [pr.headSha, pr.number, pr.sourceBranch, pr.url]);
	const historyQuery = useQuery(sessionWorkspaceHistoryQueryOptions(sessionId, errorMessage, hostId, branch));
	const unsupported = historyQuery.data !== undefined && !isPRHistory(historyQuery.data);
	const history = isPRHistory(historyQuery.data) ? historyQuery.data : undefined;
	const request = useMemo(() => commitSelectionRequest(branch, ALL_COMMITS, undefined, history), [branch, history]);
	const selectionQuery = useQuery({ ...selectionOptions(sessionId, hostId, errorMessage, request), enabled: request !== undefined });
	const target = useMemo(() => {
		const built = buildReviewTarget({
			branch,
			changes: ALL_COMMITS,
			manifest: undefined,
			legacy: false,
			history,
			historyError: historyQuery.error,
			selection: request ? { data: selectionQuery.data, error: selectionQuery.error, pending: selectionQuery.isPending } : undefined,
		});
		// Until the history fences the PR's tip, a file opened from it would read
		// whatever the PR points at by then, not what the list shows.
		return built.source && !history ? { ...built, openable: false } : built;
	}, [branch, history, historyQuery.error, request, selectionQuery.data, selectionQuery.error, selectionQuery.isPending]);

	// A moved head or base fails the read it fenced: read the PR's history again.
	const selectionErrorCode = workspaceErrorCode(selectionQuery.error);
	useEffect(() => {
		if (selectionErrorCode !== "WORKSPACE_REF_MOVED") return;
		void queryClient.invalidateQueries({ queryKey: sessionWorkspaceHistoryQueryOptions(sessionId, errorMessage, hostId, branch).queryKey });
	}, [branch, errorMessage, hostId, queryClient, selectionErrorCode, sessionId]);

	return {
		target,
		unsupported,
		retry: () => {
			// A missing folder is remembered for a minute; Retry asks the daemon again.
			clearMissingWorkspace(sessionId, hostId);
			if (historyQuery.isError) void historyQuery.refetch();
			if (selectionQuery.isError) void selectionQuery.refetch();
		},
	};
}

/**
 * Reads a PR's Files tab before it opens: its history, its combined files,
 * then the first page of diffs, each under the key the tab reads, so the tab
 * shows the PR's diff as soon as it is picked. A failed read is left to the
 * tab, which reads it again when it mounts.
 */
export async function prefetchPRReview(queryClient: QueryClient, { errorMessage, hostId, ignoreWhitespace, pr, sessionId }: {
	errorMessage: string;
	hostId?: string;
	ignoreWhitespace: boolean;
	pr: PRReviewPR;
	sessionId: string;
}) {
	const branch = prReviewBranch(pr);
	// Kept as long as the prefetched diffs, so a tab opened later finds all three.
	const history = await queryClient.fetchQuery({ ...sessionWorkspaceHistoryQueryOptions(sessionId, errorMessage, hostId, branch), retry: false, gcTime: PREFETCH_GC_MS });
	if (!isPRHistory(history)) return;
	const request = commitSelectionRequest(branch, ALL_COMMITS, undefined, history);
	if (!request) return;
	const selection = await queryClient.fetchQuery({ ...selectionOptions(sessionId, hostId, errorMessage, request), retry: false, gcTime: PREFETCH_GC_MS });
	const target = buildReviewTarget({ branch, changes: ALL_COMMITS, manifest: undefined, legacy: false, history, selection: { data: selection, error: null, pending: false } });
	if (target.state !== "ready") return;
	await prefetchReviewTargetDiffs(queryClient, { cacheKey: `${sessionUiKey(sessionId, hostId)}:pr:${pr.url}`, hostId, ignoreWhitespace, sessionId, target });
}
