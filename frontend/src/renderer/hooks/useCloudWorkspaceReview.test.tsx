import { cloudWorkspaceImageQueryKey } from "../components/chat/chat-image-source";
import { focusManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { FILE_REFERENCE_RESOLVE_UNSUPPORTED, type ChatFileReference } from "../../shared/chat-file-reference";
import { WorkspaceRequestError } from "./useSessionWorkspaceFiles";
import { CloudCpError, withWorkspaceRepository, type CloudCpClient } from "../lib/cloud-cp";
import { cloudPoll } from "../lib/cloud-poll";
import { cloudWorkerStartingWait, resetCloudWorkerStartingForTests, WORKER_STARTING_CODE } from "../lib/cloud-worker-starting";
import {
	cloudFileReferenceQueryKey,
	cloudFilesReviewDataSource,
	invalidateCloudFileReferences,
	cloudWorkspaceReviewRevisionQueryOptions,
	cloudWorkspaceView,
	resolveCloudFileReference,
	cloudWorkspaceReviewDiffsQueryOptions,
	cloudWorkspaceReviewFileQueryOptions,
	cloudWorkspaceReviewQueryKey,
	cloudWorkspaceReviewSearchQueryOptions,
	cloudWorkspaceReviewSummaryQueryOptions,
	cloudWorkspaceReviewSummaryRetry,
	invalidateCloudWorkspaceReviewEvent,
	refreshCloudWorkspaceSummaryEvent,
	REVIEW_SUMMARY_MAX_FAILED_POLLS,
	REVIEW_SUMMARY_MAX_POLL_MS,
	REVIEW_SUMMARY_POLL_MS,
	reviewSummaryFailedPolls,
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

	it("keys view reads by the view, its fence and its picked commits, and sends the view", async () => {
		const getWorkspaceReviewDiffs = vi.fn().mockResolvedValue({ workspaceVersion: "view-v", groups: [] });
		const client = { getWorkspaceReviewDiffs } as unknown as CloudCpClient;
		const view = { prNumber: 12, sourceUrl: "https://github.com/acme/app/pull/12", expectedTipSha: "t", expectedBaseSha: "b", commitShas: ["c1", "c2"] };
		const diffs = cloudWorkspaceReviewDiffsQueryOptions({ client, baseUrl: "https://cloud.example", orgId: "org-1", sessionId: "session-1", paths: ["a.ts"], scope: "committed", view });
		expect(diffs.queryKey.slice(-2)).toEqual(["view", "pr:https://github.com/acme/app/pull/12@t:b|c1,c2"]);
		await diffs.queryFn();
		expect(getWorkspaceReviewDiffs).toHaveBeenCalledWith("org-1", "session-1", expect.objectContaining({ scope: "committed", ...view }));
		const revision = cloudWorkspaceReviewRevisionQueryOptions({ client, baseUrl: "https://cloud.example", orgId: "org-1", sessionId: "session-1", query: { path: "a.ts", scope: "committed", side: "after", branch: "main", commitShas: ["c1"] } });
		expect(revision.queryKey.slice(-2)).toEqual(["view", "branch:main@:|c1"]);
		// A remote branch reads as origin/<name> on the Cloud routes.
		expect(cloudWorkspaceView({ branch: "refs/remotes/origin/feat/x", expectedTipSha: "t" }, [])).toEqual({ branch: "origin/feat/x", expectedTipSha: "t", expectedBaseSha: undefined, commitShas: [] });
		expect(cloudWorkspaceView(undefined)).toBeUndefined();
	});

	it("lists a Cloud session's branches, histories and commit selections as the Files review reads them", async () => {
		const getWorkspaceBranches = vi.fn().mockResolvedValue({ supported: true, truncated: false, defaultBranch: "main", branches: [{ kind: "remote", name: "origin/feat/x", tipSha: "t", checkedOut: false, isDefault: false }] });
		const getWorkspaceHistory = vi.fn().mockResolvedValue({ view: { kind: "branch", name: "origin/feat/x", tipSha: "t", baseSha: "", baseRef: "origin/main", rangeMode: "since_base" }, commits: [], commitsTruncated: false, rangeSummary: { files: 1, additions: 2, deletions: 0 } });
		const getWorkspaceCommitSelection = vi.fn().mockResolvedValue({ tipSha: "t", contiguous: false, combinable: false, conflict: "c".repeat(40), files: [], summary: { files: 0, additions: 0, deletions: 0 }, truncated: false });
		const client = withWorkspaceRepository({ getWorkspaceBranches, getWorkspaceHistory, getWorkspaceCommitSelection } as unknown as CloudCpClient, "docs");
		const source = cloudFilesReviewDataSource({ client, baseUrl: "https://cloud.example", orgId: "org-1", sessionId: "session-1" });
		const branches = source.branches("no branches");
		expect(branches.queryKey).toEqual(["cloud-workspace-review", "https://cloud.example", "org-1", "session-1", "repository:docs", "branches"]);
		await expect(branches.queryFn()).resolves.toMatchObject({ sessionId: "session-1", supported: true, branches: [{ name: "origin/feat/x" }] });
		const history = source.history("no history", { kind: "branch", name: "refs/remotes/origin/feat/x", tipSha: "t" });
		await expect(history.queryFn()).resolves.toMatchObject({ view: { kind: "branch", tipSha: "t", baseSha: undefined, rangeMode: "since_base" }, rangeSummary: { files: 1 } });
		expect(getWorkspaceHistory).toHaveBeenCalledWith("org-1", "session-1", { branch: "origin/feat/x" }, { repository: "docs" });
		const selection = source.commitSelection({ commitShas: ["c1", "c2"], errorMessage: "no selection", selectionKey: "k", view: { branch: "refs/remotes/origin/feat/x", expectedTipSha: "t" } });
		await expect(selection.queryFn()).resolves.toMatchObject({ combinable: false, conflict: { commitSha: "c".repeat(40), paths: [], reason: "conflict" } });
		expect(getWorkspaceCommitSelection).toHaveBeenCalledWith("org-1", "session-1", expect.objectContaining({ branch: "origin/feat/x", expectedTipSha: "t", commitShas: ["c1", "c2"] }), { repository: "docs" });
		expect(source.checkedOutHistory).toBe(false);
	});

	it("hides the branch menu for a worker or control plane without views, and keeps other failures' codes", async () => {
		for (const status of [501, 404]) {
			const client = { getWorkspaceBranches: vi.fn().mockRejectedValue(new CloudCpError("unsupported", { status, code: status === 501 ? "WORKSPACE_VIEW_UNSUPPORTED" : undefined })) } as unknown as CloudCpClient;
			const source = cloudFilesReviewDataSource({ client, baseUrl: "b", orgId: "o", sessionId: "s" });
			await expect(source.branches("e").queryFn()).resolves.toEqual({ sessionId: "s", supported: false, truncated: false, branches: [] });
		}
		const moved = { getWorkspaceHistory: vi.fn().mockRejectedValue(new CloudCpError("moved", { status: 404, code: "PR_NOT_FOUND" })) } as unknown as CloudCpClient;
		const error = await cloudFilesReviewDataSource({ client: moved, baseUrl: "b", orgId: "o", sessionId: "s" }).history("e", { kind: "pull_request", number: 4, url: "", branch: "x" }).queryFn().catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(WorkspaceRequestError);
		expect(error).toMatchObject({ code: "PR_NOT_FOUND", status: 404 });
	});

	it("resolves a chat reference through the control plane, naming a sibling repository, and stops asking once unsupported", async () => {
		const reference = { referenceFormat: "numbered-v1", id: "r1", order: 1, sessionId: "s", hostId: "local", path: "../docs/src/a.ts", side: "new", line: 2, endLine: 3, lines: [], source: { kind: "workspace" }, truncated: false } as unknown as ChatFileReference;
		const resolveFileReference = vi.fn().mockResolvedValue({ state: "moved", path: "src/b.ts", line: 4 });
		const resolve = resolveCloudFileReference({ resolveFileReference } as unknown as CloudCpClient, "org", { current: false });
		await expect(resolve(reference)).resolves.toEqual({ state: "moved", path: "../docs/src/b.ts", line: 4 });
		expect(resolveFileReference).toHaveBeenCalledWith("org", "s", expect.objectContaining({ path: "src/a.ts", repository: "docs", id: "r1" }), { signal: undefined });
		expect(resolveFileReference.mock.calls[0][2]).not.toHaveProperty("hostId");

		const unsupported = vi.fn().mockRejectedValue(new CloudCpError("no", { status: 501, code: "WORKSPACE_VIEW_UNSUPPORTED" }));
		const flag = { current: false };
		const old = resolveCloudFileReference({ resolveFileReference: unsupported } as unknown as CloudCpClient, "org", flag);
		await expect(old({ ...reference, path: "a.ts" })).rejects.toThrow(FILE_REFERENCE_RESOLVE_UNSUPPORTED);
		await expect(old({ ...reference, path: "a.ts" })).rejects.toThrow(FILE_REFERENCE_RESOLVE_UNSUPPORTED);
		expect(unsupported).toHaveBeenCalledTimes(1);
		const invalid = resolveCloudFileReference({ resolveFileReference: vi.fn().mockRejectedValue(new CloudCpError("bad", { status: 400, code: "CHAT_FILE_REFERENCE_INVALID" })) } as unknown as CloudCpClient, "org", { current: false });
		await expect(invalid(reference)).rejects.toThrow("CHAT_FILE_REFERENCE_INVALID");
	});

	it("resolves at most two of a chat's chips at once, and drops a waiting one whose chip went away", async () => {
		// Each resolution is a worker request; the control plane admits only a
		// few per session, shared with the Files review.
		const reference = { id: "r", order: 1, sessionId: "s", path: "a.ts", side: "new", line: 1, endLine: 1, lines: [], source: { kind: "workspace" }, truncated: false } as unknown as ChatFileReference;
		const pending: Array<() => void> = [];
		const resolveFileReference = vi.fn(() => new Promise((resolve) => pending.push(() => resolve({ state: "unchanged" }))));
		const resolve = resolveCloudFileReference({ resolveFileReference } as unknown as CloudCpClient, "org", { current: false });
		const gone = new AbortController();
		const reads = [resolve({ ...reference, id: "1" }), resolve({ ...reference, id: "2" }), resolve({ ...reference, id: "3" }, gone.signal), resolve({ ...reference, id: "4" })];
		await vi.waitFor(() => expect(resolveFileReference).toHaveBeenCalledTimes(2));
		gone.abort();
		await expect(reads[2]).rejects.toThrow();
		pending.shift()?.();
		await expect(reads[0]).resolves.toEqual({ state: "unchanged" });
		// The aborted chip's turn went to the next one waiting.
		await vi.waitFor(() => expect(resolveFileReference).toHaveBeenCalledTimes(3));
		expect(resolveFileReference.mock.calls.map((call) => (call as unknown as [string, string, { id: string }])[2].id)).toEqual(["1", "2", "4"]);
		pending.splice(0).forEach((finish) => finish());
		await expect(Promise.all([reads[1], reads[3]])).resolves.toHaveLength(2);
	});

	it("stops chips waiting their turn once the control plane answers that it cannot resolve them", async () => {
		const reference = { id: "r", order: 1, sessionId: "s", path: "a.ts", side: "new", line: 1, endLine: 1, lines: [], source: { kind: "workspace" }, truncated: false } as unknown as ChatFileReference;
		const pending: Array<() => void> = [];
		const resolveFileReference = vi.fn(() => new Promise((_resolve, reject) => pending.push(() => reject(new CloudCpError("no", { status: 501, code: "WORKSPACE_VIEW_UNSUPPORTED" })))));
		const flag = { current: false };
		const resolve = resolveCloudFileReference({ resolveFileReference } as unknown as CloudCpClient, "org", flag);
		const reads = ["1", "2", "3", "4"].map((id) => resolve({ ...reference, id }));
		await vi.waitFor(() => expect(resolveFileReference).toHaveBeenCalledTimes(2));
		pending.splice(0).forEach((refuse) => refuse());
		for (const read of reads) await expect(read).rejects.toThrow(FILE_REFERENCE_RESOLVE_UNSUPPORTED);
		// The two that waited never asked the route the first answer marked unsupported.
		expect(resolveFileReference).toHaveBeenCalledTimes(2);
		expect(flag.current).toBe(true);
	});

	it("asks a returning worker again for chips the one before it could not resolve", async () => {
		const queryClient = new QueryClient();
		const event = (type: string) => ({ type, sessionId: "s", sequence: 1, payload: {}, createdAt: "2026-11-29T00:00:00Z" });
		const flag = { current: true };
		await invalidateCloudFileReferences(queryClient, "b", "o", "s", event("workspace.changed"), flag);
		expect(flag.current).toBe(true);
		for (const type of ["worker.connected", "worker.ready"]) {
			flag.current = true;
			await invalidateCloudFileReferences(queryClient, "b", "o", "s", event(type), flag);
			expect(flag.current).toBe(false);
		}
	});

	it("reads branches and failed histories again when the session's worker comes back, in every repository", async () => {
		const queryClient = new QueryClient();
		const key = cloudWorkspaceReviewQueryKey("b", "o", "s");
		const keys = {
			branches: [...key, "branches"],
			history: [...key, "history", "branch", "feat", "t"],
			siblingHistory: [...key, "repository:docs", "history", "pr", "#4", "t"],
			loadedHistory: [...key, "history", "pr", "#5", "t"],
			loadedSiblingHistory: [...key, "repository:docs", "history", "branch", "main", "t"],
			summary: [...key, "summary"],
			selection: [...key, "history-selection", "k", ""],
			otherSession: [...cloudWorkspaceReviewQueryKey("b", "o", "other"), "branches"],
			otherSessionHistory: [...cloudWorkspaceReviewQueryKey("b", "o", "other"), "history", "branch", "feat", "t"],
		};
		const failed = new Set([keys.history, keys.siblingHistory, keys.otherSessionHistory]);
		for (const queryKey of Object.values(keys)) {
			if (!failed.has(queryKey)) {
				queryClient.setQueryData(queryKey, {});
				continue;
			}
			// Answered WORKER_UNAVAILABLE while the worker was away.
			await queryClient.fetchQuery({ queryKey, queryFn: () => Promise.reject(new Error("WORKER_UNAVAILABLE")), retry: false }).catch(() => undefined);
		}
		// A failed fetch already marks its query invalidated, so watch which
		// queries the event invalidates rather than reading that flag.
		const invalidate = Object.fromEntries(Object.entries(keys).map(([name, queryKey]) => [name, vi.spyOn(queryClient.getQueryCache().find({ queryKey, exact: true })!, "invalidate")]));
		await invalidateCloudWorkspaceReviewEvent(queryClient, key, { sessionId: "s", sequence: 4, type: "worker.connected", payload: {}, createdAt: "2026-11-29T00:00:00Z" });
		const invalidated = Object.fromEntries(Object.entries(invalidate).map(([name, spy]) => [name, spy.mock.calls.length > 0]));
		// A history that loaded is keyed by its tip and can't be stale: a big
		// PR's git log is not rerun on every pause and resume.
		expect(invalidated).toEqual({
			branches: true, history: true, siblingHistory: true, loadedHistory: false, loadedSiblingHistory: false,
			summary: false, selection: false, otherSession: false, otherSessionHistory: false,
		});
	});

	it("reads chips again after the workspace changes or the session's worker comes back", async () => {
		const queryClient = new QueryClient();
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const event = (type: string) => ({ type, sessionId: "s", sequence: 1, payload: {}, createdAt: "2026-11-28T00:00:00Z" });
		for (const type of ["workspace.changed", "worker.connected", "worker.ready"]) {
			await invalidateCloudFileReferences(queryClient, "b", "o", "s", event(type));
		}
		await invalidateCloudFileReferences(queryClient, "b", "o", "s", event("chat.turn_completed"));
		// A read still running started before the event: it is replaced, not kept.
		// A changed workspace also draws its images again: one may be rewritten.
		expect(invalidate.mock.calls.map(([filters]) => filters)).toEqual([
			{ queryKey: cloudFileReferenceQueryKey("b", "o", "s") },
			{ queryKey: cloudWorkspaceImageQueryKey("b", "o", "s") },
			{ queryKey: cloudFileReferenceQueryKey("b", "o", "s") },
			{ queryKey: cloudFileReferenceQueryKey("b", "o", "s") },
		]);
	});
});

// A first read of an image that started before the workspace changed is
// replaced, not kept: without data, an invalidation alone would keep its answer.
describe("Cloud workspace images after the workspace changes", () => {
	it("replaces a first read still running with one made after the change", async () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const key = cloudWorkspaceImageQueryKey("b", "o", "s", "a.png");
		let reads = 0;
		const observer = new QueryObserver(queryClient, {
			queryKey: key,
			queryFn: ({ signal }) => {
				reads += 1;
				const answer = reads === 1 ? "old" : "new";
				return new Promise<string>((resolve, reject) => {
					const timer = setTimeout(() => resolve(answer), reads === 1 ? 50 : 1);
					signal.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("aborted")); });
				});
			},
		});
		const unsubscribe = observer.subscribe(() => {});
		await vi.waitFor(() => expect(reads).toBe(1));
		await invalidateCloudFileReferences(queryClient, "b", "o", "s", { type: "workspace.changed", sessionId: "s", sequence: 1, payload: {}, createdAt: "2026-12-13T00:00:00Z" });
		await vi.waitFor(() => expect(queryClient.getQueryData(key)).toBe("new"));
		unsubscribe();
	});
});

describe("Cloud workspace review summary polling", () => {
	afterEach(() => {
		vi.useRealTimers();
		resetCloudWorkerStartingForTests();
	});

	it("backs off after a failed poll and stops after too many in a row", () => {
		expect(reviewSummaryPollInterval(0)).toBe(30_000);
		expect(reviewSummaryPollInterval(1)).toBe(60_000);
		expect(reviewSummaryPollInterval(2)).toBe(120_000);
		expect(reviewSummaryPollInterval(3)).toBe(240_000);
		expect(reviewSummaryPollInterval(5)).toBe(REVIEW_SUMMARY_MAX_POLL_MS);
		expect(reviewSummaryPollInterval(REVIEW_SUMMARY_MAX_FAILED_POLLS)).toBe(false);
	});

	it("does not ask a timed-out summary again within the same poll", () => {
		expect(cloudWorkspaceReviewSummaryRetry(0, new CloudCpError("gateway timeout", { status: 504 }))).toBe(false);
		expect(cloudWorkspaceReviewSummaryRetry(0, new CloudCpError("timed out", { status: 502, code: "WORKER_TIMEOUT" }))).toBe(false);
		expect(cloudWorkspaceReviewSummaryRetry(0, new CloudCpError("server error", { status: 500 }))).toBe(true);
		expect(cloudWorkspaceReviewSummaryRetry(0, new CloudCpError("conflict", { status: 409 }))).toBe(false);
	});

	// cloudWorkerRequest reads the first timeouts in a row as a starting worker,
	// and a workspace read asks a starting worker again once its wait ends. The
	// summary still leaves a timeout to its next backed-off poll, while the
	// control plane's explicit WORKER_STARTING is asked again within the poll.
	it("leaves a timeout read as a starting worker to the next poll, and asks an explicit starting answer again", async () => {
		vi.useFakeTimers();
		const queryClient = new QueryClient();
		const watch = (sessionId: string, failure: () => CloudCpError) => {
			const getWorkspaceReview = vi.fn(async () => { throw failure(); });
			const options = cloudWorkspaceReviewSummaryQueryOptions({
				client: { getWorkspaceReview } as unknown as CloudCpClient,
				baseUrl: "https://cloud.example", orgId: "org-1", sessionId, visible: true,
			});
			const unsubscribe = new QueryObserver(queryClient, options as never).subscribe(() => undefined);
			return { getWorkspaceReview, unsubscribe, query: () => queryClient.getQueryCache().find({ queryKey: options.queryKey, exact: true }) };
		};
		const timedOut = watch("session-timeout", () => new CloudCpError("The worker did not answer in time.", { status: 504 }));
		const starting = watch("session-starting", () =>
			new CloudCpError("The session's workspace is still starting.", { status: 503, code: WORKER_STARTING_CODE, retryAfterMs: 1_000 }));
		try {
			await vi.advanceTimersByTimeAsync(1_500);
			// The timeout is read as a starting worker (the session's reads
			// wait), yet its poll failed at once rather than asking again.
			expect(cloudWorkerStartingWait("org-1", "session-timeout")).toBe(true);
			expect(timedOut.getWorkspaceReview).toHaveBeenCalledTimes(1);
			expect(timedOut.query()?.state.status).toBe("error");
			// The starting answer was asked again after its Retry-After, still loading.
			expect(starting.getWorkspaceReview).toHaveBeenCalledTimes(2);
			expect(starting.query()?.state.status).toBe("pending");

			// The timed-out summary is asked again by its backed-off poll (60 s
			// +-20%, lib/cloud-poll), not before.
			await vi.advanceTimersByTimeAsync(46_000);
			expect(timedOut.getWorkspaceReview).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(25_000);
			expect(timedOut.getWorkspaceReview).toHaveBeenCalledTimes(2);
		} finally {
			timedOut.unsubscribe();
			starting.unsubscribe();
			queryClient.clear();
		}
	});

	// The control plane answers WORKSPACE_REVIEW_PREPARING after waiting for
	// the worker, and the client has already asked again after its
	// Retry-After. The poll leaves it to its next backed-off poll, as a
	// timeout; the worker is up, so the session's other reads do not wait.
	it("leaves a summary the control plane is still preparing to the next poll", async () => {
		expect(cloudWorkspaceReviewSummaryRetry(0, new CloudCpError("preparing", { status: 429, code: "WORKSPACE_REVIEW_PREPARING" }))).toBe(false);
		expect(cloudWorkspaceReviewSummaryRetry(0, new CloudCpError("busy", { status: 429, code: "RATE_LIMITED" }))).toBe(true);
		vi.useFakeTimers();
		const queryClient = new QueryClient();
		const getWorkspaceReview = vi.fn(async () => {
			throw new CloudCpError("The worker is still reading the workspace's changes.", { status: 429, code: "WORKSPACE_REVIEW_PREPARING", retryAfterMs: 5_000 });
		});
		const options = cloudWorkspaceReviewSummaryQueryOptions({
			client: { getWorkspaceReview } as unknown as CloudCpClient,
			baseUrl: "https://cloud.example", orgId: "org-1", sessionId: "session-preparing", visible: true,
		});
		const unsubscribe = new QueryObserver(queryClient, options as never).subscribe(() => undefined);
		try {
			await vi.advanceTimersByTimeAsync(1_500);
			expect(getWorkspaceReview).toHaveBeenCalledTimes(1);
			expect(queryClient.getQueryCache().find({ queryKey: options.queryKey, exact: true })?.state.status).toBe("error");
			expect(cloudWorkerStartingWait("org-1", "session-preparing")).toBe(false);

			// Asked again by its backed-off poll (60 s +-20%, lib/cloud-poll), not before.
			await vi.advanceTimersByTimeAsync(46_000);
			expect(getWorkspaceReview).toHaveBeenCalledTimes(1);
			await vi.advanceTimersByTimeAsync(25_000);
			expect(getWorkspaceReview).toHaveBeenCalledTimes(2);
		} finally {
			unsubscribe();
			queryClient.clear();
		}
	});

	// One session sent about a thousand failing summary requests in 14 hours:
	// every 5 s poll waited out the control plane's 504 and was retried
	// twice. A summary that keeps timing out now asks once per backed-off
	// poll, then stops until the person retries; an answer resumes the poll.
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
		expect(sent).toBe(REVIEW_SUMMARY_MAX_FAILED_POLLS);
		expect(reviewSummaryPollingStopped(queryClient.getQueryCache().find({ queryKey: options.queryKey, exact: true }))).toBe(true);

		// Stopped: nothing more is sent on its own.
		await vi.advanceTimersByTimeAsync(60 * 60_000);
		expect(getWorkspaceReview.mock.calls.length).toBe(sent);

		// The person retries and the worker answers: the poll resumes.
		answer = true;
		await observer.refetch();
		expect(getWorkspaceReview.mock.calls.length).toBe(sent + 1);
		expect(reviewSummaryPollingStopped(queryClient.getQueryCache().find({ queryKey: options.queryKey, exact: true }))).toBe(false);
		// The next poll comes within the interval +20% (lib/cloud-poll).
		await vi.advanceTimersByTimeAsync(REVIEW_SUMMARY_POLL_MS * 1.2 + 1_000);
		expect(getWorkspaceReview.mock.calls.length).toBe(sent + 2);

		unsubscribe();
		queryClient.clear();
	});

	// The app's queries do not refetch on focus (query-client.ts). A summary
	// that stopped polling does, so a worker that recovered while the person
	// was away shows up when they come back, without a Retry; a summary still
	// polled is not asked again on focus.
	it("asks a stopped summary again when the window regains focus", async () => {
		vi.useFakeTimers();
		const queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false } } });
		queryClient.mount();
		let answer = false;
		const getWorkspaceReview = vi.fn(async () => {
			if (answer) return { repositories: [], sections: { unstaged: [], staged: [], untracked: [], committed: [] }, summary: { files: 0 }, files: [], commits: [] };
			throw new CloudCpError("The worker did not answer in time.", { status: 504 });
		});
		const options = cloudWorkspaceReviewSummaryQueryOptions({
			client: { getWorkspaceReview } as unknown as CloudCpClient,
			baseUrl: "https://cloud.example", orgId: "org-1", sessionId: "session-focus", visible: true,
		});
		const find = () => queryClient.getQueryCache().find({ queryKey: options.queryKey, exact: true });
		const observer = new QueryObserver(queryClient, options as never);
		const unsubscribe = observer.subscribe(() => undefined);
		const refocus = async () => {
			focusManager.setFocused(false);
			focusManager.setFocused(true);
			await vi.advanceTimersByTimeAsync(0);
		};
		try {
			await vi.advanceTimersByTimeAsync(14 * 60 * 60_000);
			expect(reviewSummaryPollingStopped(find())).toBe(true);
			const sent = getWorkspaceReview.mock.calls.length;

			// The worker recovered while the person was away.
			answer = true;
			await refocus();
			expect(getWorkspaceReview.mock.calls.length).toBe(sent + 1);
			expect(reviewSummaryPollingStopped(find())).toBe(false);

			// Polled again, so a focus asks nothing more.
			await vi.advanceTimersByTimeAsync(1_000);
			const polled = getWorkspaceReview.mock.calls.length;
			await refocus();
			expect(getWorkspaceReview.mock.calls.length).toBe(polled);
		} finally {
			focusManager.setFocused(undefined);
			unsubscribe();
			queryClient.unmount();
			queryClient.clear();
		}
	});

	// The streak's baseline belongs to the Query instance: a summary query that
	// answered after many failures and was then collected (the panel closed past
	// gcTime) comes back counting from 0, and its first failure backs off rather
	// than reading as no failure against the old baseline.
	it("backs off on the first failure of a summary whose earlier query was collected", async () => {
		const queryClient = new QueryClient();
		let fail = true;
		const getWorkspaceReview = vi.fn(async () => {
			if (fail) throw new CloudCpError("conflict", { status: 409 });
			return { repositories: [], sections: { unstaged: [], staged: [], untracked: [], committed: [] }, summary: { files: 0 }, files: [], commits: [] };
		});
		const options = cloudWorkspaceReviewSummaryQueryOptions({
			client: { getWorkspaceReview } as unknown as CloudCpClient,
			baseUrl: "https://cloud.example", orgId: "org-1", sessionId: "session-gc", visible: true,
		});
		const find = () => queryClient.getQueryCache().find({ queryKey: options.queryKey, exact: true })!;
		for (let i = 0; i < 20; i++) await queryClient.fetchQuery({ ...options, retry: false, staleTime: 0 }).catch(() => undefined);
		fail = false;
		await queryClient.fetchQuery({ ...options, retry: false, staleTime: 0 });
		expect(find().state.errorUpdateCount).toBe(20);
		expect(reviewSummaryFailedPolls(find())).toBe(0);

		// Collected, then read again while the worker fails.
		queryClient.removeQueries({ queryKey: options.queryKey, exact: true });
		fail = true;
		await queryClient.fetchQuery({ ...options, retry: false, staleTime: 0 }).catch(() => undefined);
		expect(find().state.errorUpdateCount).toBe(1);
		expect(reviewSummaryFailedPolls(find())).toBe(1);
		expect(reviewSummaryPollInterval(reviewSummaryFailedPolls(find()))).toBe(60_000);
		queryClient.clear();
	});
});

describe("Cloud workspace change totals after the session's events", () => {
	const key = cloudWorkspaceReviewQueryKey("https://cloud.example", "org-1", "session-1");
	const event = (type: string, sequence: number) => ({ sessionId: "session-1", sequence, type, payload: {}, createdAt: "2026-12-20T00:00:00Z" });

	/** An active query under `queryKey`, counting its reads. */
	async function watch(queryClient: QueryClient, queryKey: readonly unknown[]) {
		const read = vi.fn(async () => ({}));
		const observer = new QueryObserver(queryClient, { queryKey, queryFn: read, staleTime: Infinity });
		observer.subscribe(() => undefined);
		await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
		return read;
	}

	it("reads the totals once per workspace change or ended turn, however many views hear it", async () => {
		const queryClient = new QueryClient();
		const summary = await watch(queryClient, [...key, "summary"]);
		const files = await watch(queryClient, [...key, "files"]);
		const changed = event("workspace.changed", 2);
		// Quick Details and the inspector each hear the same event.
		await refreshCloudWorkspaceSummaryEvent(queryClient, key, changed);
		await refreshCloudWorkspaceSummaryEvent(queryClient, key, changed);
		expect(summary).toHaveBeenCalledTimes(2);
		expect(files).toHaveBeenCalledOnce();
		let reads = 2;
		for (const [sequence, type] of [[3, "chat.turn_completed"], [4, "chat.turn_interrupted"], [5, "chat.turn_aborted"]] as const) {
			await refreshCloudWorkspaceSummaryEvent(queryClient, key, event(type, sequence));
			expect(summary).toHaveBeenCalledTimes(++reads);
		}
		await refreshCloudWorkspaceSummaryEvent(queryClient, key, event("chat.message", 6));
		expect(summary).toHaveBeenCalledTimes(reads);
		queryClient.clear();
	});

	it("only marks the totals as changed while nobody can see the app", async () => {
		const queryClient = new QueryClient();
		const summary = await watch(queryClient, [...key, "summary"]);
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
		try {
			await refreshCloudWorkspaceSummaryEvent(queryClient, key, event("chat.turn_completed", 2));
			expect(summary).toHaveBeenCalledOnce();
			expect(queryClient.getQueryState([...key, "summary"])?.isInvalidated).toBe(true);
		} finally {
			Reflect.deleteProperty(document, "visibilityState");
		}
		await refreshCloudWorkspaceSummaryEvent(queryClient, key, event("chat.turn_completed", 3));
		expect(summary).toHaveBeenCalledTimes(2);
		queryClient.clear();
	});

	it.each([
		["a read from before it ends after it", false],
		["the reads failed and the poll stopped", true],
	])("reads the totals on return for a turn that ended while away when %s", async (_when, failing) => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const answers: Array<(ok: boolean) => void> = [];
		const read = vi.fn(() => new Promise((resolve, reject) => { answers.push((ok) => (ok ? resolve({}) : reject(new Error("down")))); }));
		const observer = new QueryObserver(queryClient, {
			queryKey: [...key, "summary"], queryFn: read, staleTime: Infinity,
			refetchInterval: (query) => cloudPoll(query, query.state.status === "error" ? false : 60_000),
		});
		const stop = observer.subscribe(() => undefined);
		const hide = (hidden: boolean) => {
			if (hidden) Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
			else Reflect.deleteProperty(document, "visibilityState");
			document.dispatchEvent(new Event("visibilitychange"));
		};
		try {
			answers[0]!(!failing);
			await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
			if (!failing) void observer.refetch();
			const before = failing ? 1 : 2;
			await vi.waitFor(() => expect(answers).toHaveLength(before));
			hide(true);
			await refreshCloudWorkspaceSummaryEvent(queryClient, key, event("chat.turn_completed", 2));
			if (!failing) answers[1]!(true);
			await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
			expect(read).toHaveBeenCalledTimes(before);
			hide(false);
			await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(before + 1));
			answers.at(-1)!(true);
			await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
			hide(true);
			hide(false);
			expect(read).toHaveBeenCalledTimes(before + 1);
		} finally {
			hide(false);
			stop();
			queryClient.clear();
		}
	});

	it("does not read the totals twice when the files explorer hears the same change", async () => {
		const queryClient = new QueryClient();
		const summary = await watch(queryClient, [...key, "summary"]);
		const files = await watch(queryClient, [...key, "files"]);
		const changed = event("workspace.changed", 2);
		await refreshCloudWorkspaceSummaryEvent(queryClient, key, changed);
		await invalidateCloudWorkspaceReviewEvent(queryClient, key, changed);
		expect([summary.mock.calls.length, files.mock.calls.length]).toEqual([2, 2]);
		// The other way round, too.
		const next = event("workspace.changed", 3);
		await invalidateCloudWorkspaceReviewEvent(queryClient, key, next);
		await refreshCloudWorkspaceSummaryEvent(queryClient, key, next);
		expect([summary.mock.calls.length, files.mock.calls.length]).toEqual([3, 3]);
		queryClient.clear();
	});
});
