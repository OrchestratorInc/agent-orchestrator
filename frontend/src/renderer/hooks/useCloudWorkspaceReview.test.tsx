import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CloudCpError, type CloudCpClient } from "../lib/cloud-cp";
import { resetCloudWorkerStartingForTests } from "../lib/cloud-worker-starting";
import {
	cloudWorkspaceReviewDiffsQueryOptions,
	cloudWorkspaceReviewFileQueryOptions,
	cloudWorkspaceReviewQueryKey,
	cloudWorkspaceReviewSearchQueryOptions,
	cloudWorkspaceReviewSummaryQueryOptions,
	cloudWorkspaceReviewSummaryRetry,
	invalidateCloudWorkspaceReviewEvent,
	REVIEW_SUMMARY_MAX_FAILED_POLLS,
	reviewSummaryPollingStopped,
	reviewSummaryPollInterval,
} from "./useCloudWorkspaceReview";

describe("Cloud workspace review queries", () => {
	it("keys search by query and limit and forwards cancellation", async () => {
		const searchWorkspaceReview = vi.fn().mockResolvedValue({ results: [], truncated: false });
		const search = cloudWorkspaceReviewSearchQueryOptions({
			client: { searchWorkspaceReview } as unknown as CloudCpClient,
			baseUrl: "https://cloud.example",
			orgId: "org-1",
			sessionId: "session-1",
			query: { query: "app", limit: 20 },
		});
		const controller = new AbortController();
		expect(search.queryKey).toEqual([
			"cloud-workspace-review", "https://cloud.example", "org-1", "session-1", "search", "app", "", 20,
		]);
		await search.queryFn({ signal: controller.signal });
		expect(searchWorkspaceReview).toHaveBeenCalledWith(
			"org-1", "session-1", { query: "app", limit: 20 }, { signal: controller.signal },
		);
	});

	it("keys every review request by control plane, tenant, session, scope, commit, and path", () => {
		const client = {} as CloudCpClient;
		const file = cloudWorkspaceReviewFileQueryOptions({
			client, baseUrl: "https://cloud.example", orgId: "org-1", sessionId: "session-1",
			path: "src/App.tsx", scope: "committed", commitSha: "abc",
		});
		const diffs = cloudWorkspaceReviewDiffsQueryOptions({
			client, baseUrl: "https://cloud.example", orgId: "org-1", sessionId: "session-1",
			paths: ["src/App.tsx"], scope: "staged", contextLines: 5, ignoreWhitespace: true,
			workspaceVersion: "v1",
		});
		expect(file.queryKey).toEqual([
			"cloud-workspace-review", "https://cloud.example", "org-1", "session-1", "file", "committed", "abc", "src/App.tsx",
		]);
		expect(diffs.queryKey).toEqual([
			"cloud-workspace-review", "https://cloud.example", "org-1", "session-1", "diffs", "staged", "", ["src/App.tsx"], 5, true, "v1",
		]);
	});

	it("invalidates only the matching Cloud session on workspace.changed", async () => {
		const queryClient = new QueryClient();
		const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue();
		const key = cloudWorkspaceReviewQueryKey("https://cloud.example", "org-1", "session-1");
		await invalidateCloudWorkspaceReviewEvent(queryClient, key, {
			sessionId: "session-1", sequence: 2, type: "workspace.changed", payload: { path: "README.md" }, createdAt: "2026-09-20T00:00:00Z",
		});
		expect(invalidate).toHaveBeenCalledWith({ queryKey: key });
		invalidate.mockClear();
		await invalidateCloudWorkspaceReviewEvent(queryClient, key, {
			sessionId: "session-1", sequence: 3, type: "chat.message", payload: {}, createdAt: "2026-09-20T00:00:01Z",
		});
		expect(invalidate).not.toHaveBeenCalled();
	});
});

describe("Cloud workspace review summary polling", () => {
	afterEach(() => {
		vi.useRealTimers();
		resetCloudWorkerStartingForTests();
	});

	it("backs off after a failed poll and stops after too many in a row", () => {
		expect(reviewSummaryPollInterval(0)).toBe(5_000);
		expect(reviewSummaryPollInterval(1)).toBe(10_000);
		expect(reviewSummaryPollInterval(2)).toBe(20_000);
		expect(reviewSummaryPollInterval(5)).toBe(160_000);
		expect(reviewSummaryPollInterval(REVIEW_SUMMARY_MAX_FAILED_POLLS)).toBe(false);
	});

	it("does not ask a timed-out summary again within the same poll", () => {
		expect(cloudWorkspaceReviewSummaryRetry(0, new CloudCpError("gateway timeout", { status: 504 }))).toBe(false);
		expect(cloudWorkspaceReviewSummaryRetry(0, new CloudCpError("timed out", { status: 502, code: "WORKER_TIMEOUT" }))).toBe(false);
		expect(cloudWorkspaceReviewSummaryRetry(0, new CloudCpError("server error", { status: 500 }))).toBe(true);
		expect(cloudWorkspaceReviewSummaryRetry(0, new CloudCpError("conflict", { status: 409 }))).toBe(false);
	});

	// One session sent about a thousand failing summary requests in 14 hours:
	// every 5 s poll waited out the control plane's 504 and was retried
	// twice. A summary that keeps timing out now asks a bounded number of
	// times (the worker-starting waits first, then the backed-off polls) and
	// then stops until the person retries; an answer resumes the poll.
	it("stops polling a summary that keeps timing out until it is asked again", async () => {
		vi.useFakeTimers();
		const queryClient = new QueryClient();
		let answer = false;
		const getWorkspaceReview = vi.fn(async () => {
			if (answer) return { repositories: [], sections: { unstaged: [], staged: [], untracked: [], committed: [] }, summary: { files: 0 }, files: [], commits: [] };
			throw new CloudCpError("The worker did not answer in time.", { status: 504 });
		});
		const options = cloudWorkspaceReviewSummaryQueryOptions({
			client: { getWorkspaceReview } as unknown as CloudCpClient,
			baseUrl: "https://cloud.example", orgId: "org-1", sessionId: "session-poll", visible: true,
		});
		const observer = new QueryObserver(queryClient, options as never);
		const unsubscribe = observer.subscribe(() => undefined);

		await vi.advanceTimersByTimeAsync(14 * 60 * 60_000);
		const sent = getWorkspaceReview.mock.calls.length;
		expect(sent).toBeLessThanOrEqual(3 + REVIEW_SUMMARY_MAX_FAILED_POLLS);
		expect(reviewSummaryPollingStopped(options.queryKey, observer.getCurrentResult())).toBe(true);

		// Stopped: nothing more is sent on its own.
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(getWorkspaceReview.mock.calls.length).toBe(sent);

		// The person retries and the worker answers: the poll resumes.
		answer = true;
		await observer.refetch();
		expect(getWorkspaceReview.mock.calls.length).toBe(sent + 1);
		expect(reviewSummaryPollingStopped(options.queryKey, observer.getCurrentResult())).toBe(false);
		await vi.advanceTimersByTimeAsync(5_000);
		expect(getWorkspaceReview.mock.calls.length).toBe(sent + 2);

		unsubscribe();
		queryClient.clear();
	});
});
