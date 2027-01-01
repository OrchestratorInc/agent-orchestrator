import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { CloudCpError, type CloudCpPullRequestDetails, type CloudCpPullRequestSummary } from "../lib/cloud-cp";
import { prCanMerge, prMergeRoute } from "../lib/pr-display";
import type { WorkspaceSession } from "../types/workspace";
import { mergeCloudPRDetails, useCloudPRAccess, useCloudPRDetails } from "./useCloudPRDetails";
import { usePRCommentWrites } from "./usePRCommentWrites";
import { cloudPRSummaryToSessionPRSummary } from "./useSessionScmSummary";

const cloudCp = vi.hoisted(() => ({ getPullRequestDetails: vi.fn(), postPullRequestComment: vi.fn(), resolvePullRequestThread: vi.fn() }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: cloudCp, ready: true, baseUrl: "https://cloud.test" }) }));
vi.mock("./useSendToSessionWorker", () => ({ useSendToSessionWorker: () => vi.fn() }));
const offering = vi.hoisted(() => ({ features: ["pull-request-actions"] as string[], source: "server" as string | undefined, isError: false }));
vi.mock("./useCloudOffering", () => ({ useCloudOffering: () => ({ features: offering.features, source: offering.source, isError: offering.isError }) }));

const url = "https://github.com/o/r/pull/7";
const observed = "2026-12-01T00:00:00Z";
const live: CloudCpPullRequestSummary = {
	url, number: 7, title: "Menus", state: "open", provider: "github", repository: "o/r",
	author: "jo", sourceBranch: "menus", targetBranch: "main", headSha: "abc", additions: 1, deletions: 0, changedFiles: 1,
	ci: { state: "passing", failingChecks: [] },
	mergeability: { state: "mergeable", reasons: [], conflictFiles: [], pullRequestUrl: url },
	review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [], resolvedBy: [], reviews: [] },
	updatedAt: observed, observedAt: observed, ciObservedAt: observed, reviewObservedAt: observed,
};
const pr = cloudPRSummaryToSessionPRSummary(live, false);

const details: CloudCpPullRequestDetails = {
	description: "Fixes the **menus**.", descriptionTruncated: false, labels: [{ name: "bug" }],
	requestedReviewers: [{ login: "octocat" }], commits: [{ sha: "abc", headline: "Fix menus" }], commitCount: 1,
	conversation: [{ id: "IC_1", author: "ci", isBot: true, body: "LGTM" }], createdAt: "2026-11-30T00:00:00Z",
	checks: [{ name: "test", status: "passed" }, { name: "lint", status: "failed", url: "https://ci/lint" }],
	threads: [{ id: "T_1", path: "a.ts", line: 3, resolved: false, comments: [{ id: "C_1", author: "octocat", isBot: false, body: "Nit", url: "https://github.com/o/r/pull/7#r1" }] }],
	detailsObservedAt: "2026-12-01T00:00:01Z",
};

const cloudSession = { id: "s-1", cloud: { orgId: "org-1" } } as unknown as WorkspaceSession;

const wrapper = function Wrapper({ children }: { children: ReactNode }) {
	const [client] = useState(() => new QueryClient());
	return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};

async function retryDetails(result: { current: ReturnType<typeof useCloudPRDetails> }, response: CloudCpPullRequestDetails | CloudCpError) {
	const pending = Promise.withResolvers<CloudCpPullRequestDetails>();
	cloudCp.getPullRequestDetails.mockReturnValueOnce(pending.promise);
	act(() => result.current.retry());
	await waitFor(() => expect(result.current.retrying).toBe(true));
	if (response instanceof Error) pending.reject(response);
	else pending.resolve(response);
	await waitFor(() => expect(result.current.retrying).toBe(false));
}

describe("useCloudPRDetails", () => {
	it("shares at most three transient attempts and deduplicates a later manual Retry", async () => {
		const next = Promise.withResolvers<CloudCpPullRequestDetails>();
		cloudCp.getPullRequestDetails.mockReset()
			.mockRejectedValueOnce(new TypeError("Failed to fetch"))
			.mockRejectedValueOnce(new CloudCpError("unavailable", { status: 503 }))
			.mockRejectedValueOnce(new Error("fetch failed"))
			.mockReturnValueOnce(next.promise);
		const { result } = renderHook(() => [useCloudPRDetails(pr, cloudSession), useCloudPRDetails(pr, cloudSession)], { wrapper });
		await waitFor(() => expect(result.current[0].failed).toBe(true));
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(3);
		expect(prCanMerge(result.current[0].pr!)).toBe(false);
		act(() => {
			result.current[0].retry();
			result.current[1].retry();
		});
		next.resolve(details);
		await waitFor(() => expect(result.current[1].pr?.description).toBe(details.description));
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(4);
	});

	it.each([
		{ status: 401 }, { status: 403 }, { status: 429 }, { status: 502, code: "github_rate_limited" },
		{ status: 503, code: "quota_exhausted" }, { status: 503, retryAfterMs: 30_000 },
	])("stops immediately on a refusal or cooldown %j", async (failure) => {
		cloudCp.getPullRequestDetails.mockReset().mockRejectedValue(new CloudCpError("unavailable", failure));
		const { result } = renderHook(() => useCloudPRDetails(pr, cloudSession), { wrapper });
		await waitFor(() => expect(result.current.failed).toBe(true));
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(1);
		expect(result.current.githubLimited).toBe(false);
	});

	it("retains a same-head restriction on refresh and clears the content on access denial", async () => {
		const refresh = Promise.withResolvers<CloudCpPullRequestDetails>();
		const denied = { permission: "read", via: "none" } as const;
		const grant = { permission: "write", via: "ao" } as const;
		cloudCp.getPullRequestDetails.mockReset()
			.mockResolvedValueOnce({ ...details, summary: { ...live, mergeAccess: denied } })
			.mockReturnValueOnce(refresh.promise)
			.mockRejectedValueOnce(new CloudCpError("forbidden", { status: 403 }));
		const { result, rerender } = renderHook((updatedAt) => useCloudPRDetails({ ...pr, updatedAt, mergeAccess: grant }, cloudSession), { wrapper, initialProps: observed });
		await waitFor(() => expect(result.current.pr?.mergeAccess).toEqual(denied));
		rerender("2026-12-01T00:00:02Z");
		expect(result.current.pr?.description).toBe(details.description);
		expect(result.current.pr?.mergeAccess).toEqual(denied);
		refresh.resolve({ ...details, description: "New details", detailsObservedAt: "2026-12-01T00:00:03Z" });
		await waitFor(() => expect(result.current.pr?.description).toBe("New details"));
		expect(result.current.pr?.mergeAccess).toEqual(denied);
		rerender("2026-12-01T00:00:04Z");
		await waitFor(() => expect(result.current.failed).toBe(true));
		expect(result.current.pr?.description).toBeUndefined();
		expect(prCanMerge(result.current.pr!)).toBe(false);
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(3);
	});

	it("uses the current list for readiness while refreshing and never carries an unlisted live head", async () => {
		const changed = Promise.withResolvers<CloudCpPullRequestDetails>();
		cloudCp.getPullRequestDetails.mockReset().mockResolvedValueOnce(details).mockReturnValueOnce(changed.promise).mockReturnValue(new Promise(() => {}));
		const { result, rerender } = renderHook((selected) => useCloudPRDetails(selected, cloudSession), { wrapper, initialProps: pr });
		await waitFor(() => expect(result.current.pr?.description).toBe(details.description));
		const denied = { permission: "read", via: "none" } as const;
		rerender({ ...pr, updatedAt: "2026-12-01T00:00:02Z", mergeAccess: denied, ci: { ...pr.ci, state: "failing" } });
		expect(result.current.pr?.ci.checks).toEqual([]);
		expect(result.current.pr?.mergeAccess).toEqual(denied);
		expect(prCanMerge(result.current.pr!)).toBe(false);
		const at = "2026-12-01T00:00:03Z";
		changed.resolve({ ...details, detailsObservedAt: at, summary: { ...live, headSha: "def", updatedAt: at, observedAt: at, ciObservedAt: at, reviewObservedAt: at } });
		await waitFor(() => expect(result.current.pr?.headSha).toBe("def"));
		rerender({ ...pr, updatedAt: "2026-12-01T00:00:04Z" });
		expect(result.current.pr?.description).toBeUndefined();
		expect(prCanMerge(result.current.pr!)).toBe(false);
	});

	it.each(["merged", "closed"] as const)("does not reopen a %s PR when Retry omits the summary", async (state) => {
		cloudCp.getPullRequestDetails.mockReset().mockResolvedValueOnce({
			...details, summary: { ...live, state }, unavailableSections: ["threads"],
		});
		const { result } = renderHook(() => useCloudPRDetails(pr, cloudSession), { wrapper });
		await waitFor(() => expect(result.current.pr?.state).toBe(state));
		await retryDetails(result, { ...details, detailsObservedAt: "2026-12-01T00:00:02Z" });
		expect(result.current.pr?.state).toBe(state);
		expect(prCanMerge(result.current.pr!)).toBe(false);
	});

	it.each([
		["reviews", "abc", 2], ["checks", "abc", 2],
		["reviews", "def", 3], ["checks", "def", 3],
	] as const)("rejects stale %s after a partial read on head %s", async (section, headSha, earliest) => {
		const response = (second: number, sectionSecond: number, unavailableSections: string[]): CloudCpPullRequestDetails => {
			const at = `2026-12-01T00:00:0${second}Z`;
			const sectionAt = `2026-12-01T00:00:0${sectionSecond}Z`;
			return {
				...details, detailsObservedAt: at, unavailableSections,
				summary: {
					...live, headSha: second === 2 ? live.headSha : headSha, observedAt: at, updatedAt: at,
					review: { ...live.review, decision: second === 2 ? "changes_requested" : "approved" },
					ciObservedAt: section === "checks" ? sectionAt : at,
					reviewObservedAt: section === "reviews" ? sectionAt : at,
				},
			};
		};
		const first = response(2, 2, ["threads"]);
		const partial = response(3, 1, [section]);
		cloudCp.getPullRequestDetails.mockReset().mockResolvedValueOnce(first);
		const { result } = renderHook(() => useCloudPRDetails(pr, cloudSession), { wrapper });
		await waitFor(() => expect(result.current.pr?.detailsObservedAt).toBe(first.detailsObservedAt));
		await retryDetails(result, partial);
		expect(result.current.pr).toMatchObject({ headSha, detailsObservedAt: partial.detailsObservedAt });
		await retryDetails(result, response(4, earliest - 1, []));
		expect(result.current.pr).toMatchObject({
			detailsObservedAt: partial.detailsObservedAt, unavailableSections: [section], mergeability: { state: "unknown" },
		});
		await retryDetails(result, response(4, earliest, []));
		expect(result.current.pr?.mergeability.state).toBe("mergeable");
	});

	it.each(["none", "github"] as const)("keeps the %s merge restriction when a failure precedes a response without permissions", async (via) => {
		const mergeAccess = { permission: via === "github" ? "write" : "read", via } as const;
		cloudCp.getPullRequestDetails.mockReset().mockResolvedValueOnce({
			...details, summary: { ...live, mergeAccess }, unavailableSections: ["threads"],
		});
		const { result } = renderHook(() => useCloudPRDetails(pr, cloudSession), { wrapper });
		await waitFor(() => expect(result.current.pr?.mergeAccess).toEqual(mergeAccess));
		await retryDetails(result, new CloudCpError("denied", { status: 403 }));
		expect(result.current.pr?.description).toBeUndefined();
		await retryDetails(result, { ...details, summary: live, detailsObservedAt: "2026-12-01T00:00:02Z" });
		expect(result.current.pr?.description).toBe(details.description);
		expect(result.current.pr?.mergeAccess).toEqual(mergeAccess);
		expect(prMergeRoute(result.current.pr!)).toBe(via === "github" ? "github" : "maintainer");
	});

	it("gives the PR the details the control plane read, in local AO's fields", async () => {
		cloudCp.getPullRequestDetails.mockResolvedValue(details);
		const { result } = renderHook(() => useCloudPRDetails(pr, cloudSession), { wrapper });
		await waitFor(() => expect(result.current.pr?.detailsObservedAt).toBe(details.detailsObservedAt));
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledWith("org-1", "s-1", 7, pr.url, expect.objectContaining({ allowPartial: true }));
		expect(result.current.pr).toMatchObject({
			description: details.description, requestedReviewers: details.requestedReviewers, commitCount: 1, threads: details.threads,
			conversation: details.conversation, ci: { state: "passing", checks: details.checks },
		});
		expect(result.current.failed).toBe(false);
	});

	it("separates unavailable submitted reviews from requests, labels and the commit total", () => {
		const review = { ...live.review, decision: "approved" as const, reviews: [
			{ reviewerId: "sam", verdict: "approved" as const, submittedAt: observed, autoInjectReview: false },
		] };
		const merged = mergeCloudPRDetails(pr, {
			...details, summary: { ...live, review }, unavailableSections: ["threads", "reviews", "commits", "conversation"],
			commits: [], conversation: [], threads: [],
		});
		expect(merged).toMatchObject({
			requestedReviewers: details.requestedReviewers, labels: details.labels, commitCount: 1, description: details.description,
			ci: { checks: details.checks }, review: { decision: "none", reviews: [] }, mergeability: { state: "unknown" },
		});
		expect(mergeCloudPRDetails(pr, { ...details, unavailableSections: [] })).toEqual(mergeCloudPRDetails(pr, details));
	});

	it("drops details immediately on a new head, session, or loss of access and shares the read", async () => {
		cloudCp.getPullRequestDetails.mockReset().mockResolvedValueOnce(details).mockReturnValue(new Promise(() => {}));
		const { result, rerender } = renderHook(({ selected, session }) => [
			useCloudPRDetails(selected, session), useCloudPRDetails(selected, session),
		], { wrapper, initialProps: { selected: pr, session: cloudSession } });
		await waitFor(() => expect(result.current[1].pr?.description).toBe(details.description));
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(1);
		const tick = { ...pr, updatedAt: "2026-12-01T00:00:02Z" };
		rerender({ selected: tick, session: { ...cloudSession, cloud: { ...cloudSession.cloud!, shared: true } } });
		expect(result.current[0].pr?.description).toBeUndefined();
		rerender({ selected: { ...tick, url: "https://github.com/o/else/pull/7", repo: "o/else" }, session: cloudSession });
		expect(result.current[0].pr?.description).toBeUndefined();
		rerender({ selected: { ...tick, headSha: "def" }, session: cloudSession });
		expect(result.current[0].pr?.ci.checks).toEqual([]);
		expect(result.current[0].pr?.description).toBeUndefined();
		rerender({ selected: tick, session: { ...cloudSession, id: "s-2" } });
		expect(result.current[0].pr?.description).toBeUndefined();
		offering.features = [];
		try {
			rerender({ selected: pr, session: cloudSession });
			expect(result.current[0].pr?.description).toBeUndefined();
		} finally {
			offering.features = ["pull-request-actions"];
		}
	});

	it("guards Retry against an older or tied head, even across a denial, within this query only", async () => {
		const read = (headSha: string, seconds: number, via: "ao" | "none" = "ao"): CloudCpPullRequestDetails => {
			const at = `2026-12-01T00:00:0${seconds}Z`;
			return {
				...details, description: `Head ${headSha}`, detailsObservedAt: at, unavailableSections: [],
				summary: { ...live, headSha, mergeAccess: { permission: "unknown", via }, observedAt: at, updatedAt: at, ciObservedAt: at, reviewObservedAt: at },
			};
		};
		const partial = { ...read("def", 2, "none"), unavailableSections: ["threads", "reviews", "commits", "conversation"] };
		cloudCp.getPullRequestDetails.mockReset().mockResolvedValueOnce(partial);
		const { result, rerender } = renderHook((session) => useCloudPRDetails(pr, session), { wrapper, initialProps: cloudSession });
		await waitFor(() => expect(result.current.pr?.headSha).toBe("def"));
		for (const response of [read("abc", 1), read("abc", 2), read("def", 1), { ...read("abc", 1), detailsObservedAt: read("abc", 3).detailsObservedAt }]) {
			await retryDetails(result, response);
			expect(result.current.pr).toMatchObject({
				headSha: "def", description: "Head def", mergeAccess: { via: "none" }, mergeability: { state: "unknown" }, unavailableSections: partial.unavailableSections,
			});
		}
		await retryDetails(result, new CloudCpError("denied", { status: 403 }));
		expect(result.current.failed).toBe(true);
		expect(result.current.pr?.description).toBeUndefined();
		expect(result.current.pr?.mergeability.state).toBe("unknown");
		await retryDetails(result, read("abc", 1));
		expect(result.current.pr?.description).toBeUndefined();
		expect(result.current.pr?.mergeability.state).toBe("unknown");
		await retryDetails(result, read("def", 3));
		expect(result.current.pr?.mergeAccess?.via).toBe("ao");
		expect(result.current.pr?.mergeability.state).toBe("mergeable");
		cloudCp.getPullRequestDetails.mockResolvedValueOnce(read("abc", 1));
		rerender({ ...cloudSession, id: "s-2" });
		expect(result.current.pr?.description).toBeUndefined();
		await waitFor(() => expect(result.current.pr?.description).toBe("Head abc"));
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(9);
	});

	it("rejects foreign and out-of-date observations, even if the details envelope is newer", () => {
		const observedAt = "2026-12-01T00:01:00Z";
		const tracked = { ...pr, observedAt, ciObservedAt: observedAt, reviewObservedAt: observedAt };
		const summary = { ...live, observedAt, ciObservedAt: observedAt, reviewObservedAt: observedAt };
		for (const change of [
			{ url: "https://github.com/o/other/pull/7" }, { repository: "o/other" }, { number: 8 },
			{ headSha: "def", observedAt: pr.updatedAt }, { headSha: "def", observedAt: "invalid" },
			{ headSha: "def", observedAt: "2026-12-01T00:02:00Z", reviewObservedAt: "2026-12-01T00:02:00Z" },
			{ headSha: "def" }, { observedAt: pr.updatedAt }, { ciObservedAt: pr.updatedAt }, { reviewObservedAt: pr.updatedAt },
		]) {
			const response = { ...details, summary: { ...summary, ...change }, detailsObservedAt: "2026-12-01T00:02:00Z" };
			expect(mergeCloudPRDetails(tracked, response).detailsObservedAt).toBeUndefined();
		}
	});

	it("keeps the more restrictive merge route on a fresh head and never reopens a merged PR", () => {
		const observedAt = "2026-12-01T00:02:00Z";
		const tracked = { ...pr, mergeAccess: { permission: "write", via: "github" } as const };
		const summary = {
			...live, repository: "O/R", headSha: "def", observedAt, updatedAt: observedAt, ciObservedAt: observedAt, reviewObservedAt: observedAt,
			mergeAccess: { permission: "write", via: "ao" } as const,
		};
		const read = { ...details, summary, detailsObservedAt: observedAt };
		expect(mergeCloudPRDetails(tracked, read)).toMatchObject({ headSha: "def", mergeAccess: tracked.mergeAccess });
		expect(mergeCloudPRDetails({ ...pr, state: "merged" }, read).state).toBe("merged");
		expect(mergeCloudPRDetails(pr, { ...read, summary: { ...read.summary, mergeAccess: { permission: "read", via: "none" } } }).mergeAccess?.via).toBe("none");
		const denied = { permission: "unknown", via: "none" } as const;
		for (const mergeAccess of [summary.mergeAccess, tracked.mergeAccess, { permission: "read", via: "github" } as const]) {
			const partial = { ...read, summary: { ...summary, mergeAccess: denied }, unavailableSections: ["labels"] };
			expect(mergeCloudPRDetails({ ...pr, mergeAccess }, partial)).toMatchObject({
				mergeAccess: denied, mergeability: { state: "unknown" }, labels: [], requestedReviewers: details.requestedReviewers,
			});
		}
	});

	it("keeps a server cooldown across a head change without carrying it to a different repository", async () => {
		cloudCp.getPullRequestDetails.mockReset().mockRejectedValueOnce(new CloudCpError("limited", {
			status: 429, code: "github_rate_limited", details: { retryAfterSeconds: 30 },
		})).mockResolvedValue(details);
		const { result, rerender } = renderHook((selected) => useCloudPRDetails(selected, cloudSession), { wrapper, initialProps: pr });
		await waitFor(() => expect(result.current.failed).toBe(true));
		const deadline = result.current.retryAt;
		rerender({ ...pr, headSha: "def" });
		await waitFor(() => expect(result.current.failed).toBe(true));
		expect(result.current.retryAt).toBe(deadline);
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(1);
		rerender({ ...pr, repo: "o/other", url: "https://github.com/o/other/pull/7" });
		await waitFor(() => expect(result.current.pr?.description).toBe(details.description));
		expect(result.current.retryAt).toBeUndefined();
	});

	it("reads nothing for a local session's PR", () => {
		cloudCp.getPullRequestDetails.mockClear();
		const { result } = renderHook(() => useCloudPRDetails(pr, { id: "local-1" } as WorkspaceSession), { wrapper });
		expect(result.current.pr).toBe(pr);
		expect(cloudCp.getPullRequestDetails).not.toHaveBeenCalled();
	});
});

describe("usePRCommentWrites in AO Cloud", () => {
	it("posts and replies as the person through the control plane, and resolves a thread by its comment", async () => {
		cloudCp.postPullRequestComment.mockResolvedValue({});
		cloudCp.resolvePullRequestThread.mockResolvedValue({ ok: true });
		const { result } = renderHook(() => usePRCommentWrites(mergeCloudPRDetails(pr, details), cloudSession), { wrapper });
		expect(result.current.canWrite).toBe(true);
		await result.current.postComment({ body: "Thanks" });
		expect(cloudCp.postPullRequestComment).toHaveBeenCalledWith("org-1", "s-1", 7, { prUrl: pr.url, body: "Thanks" });
		await result.current.postComment({ body: "Fixed", threadId: "T_1" });
		expect(cloudCp.postPullRequestComment).toHaveBeenLastCalledWith("org-1", "s-1", 7, { prUrl: pr.url, body: "Fixed", threadId: "T_1" });
		await result.current.resolveThread("https://github.com/o/r/pull/7#r1", "T_1");
		expect(cloudCp.resolvePullRequestThread).toHaveBeenCalledWith("org-1", "s-1", 7, "T_1", pr.url);
		await expect(result.current.postComment({ body: "x", files: [new File(["a"], "a.png")] })).rejects.toThrow();
	});

	// The control plane resolves by the thread's id, so a comment without a URL still resolves,
	// and the summary is read again: the last open thread can be what held a merge back.
	it("resolves a thread by its id and reads the Cloud summary again", async () => {
		cloudCp.resolvePullRequestThread.mockReset().mockResolvedValue({ ok: true });
		const queryClient = new QueryClient();
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		const { result } = renderHook(() => usePRCommentWrites(pr, cloudSession), {
			wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
		});
		await result.current.resolveThread("", "T_2");
		expect(cloudCp.resolvePullRequestThread).toHaveBeenCalledWith("org-1", "s-1", 7, "T_2", pr.url);
		await result.current.refresh();
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-session-scm-summary", "https://cloud.test", "org-1", "s-1"] });
	});

	// As the inspector card: no writes against a control plane that does not
	// serve them, nor for a guest, who asks the owner from the card.
	it("offers no writes without pull-request-actions or to a guest", () => {
		offering.features = [];
		expect(renderHook(() => useCloudPRAccess(cloudSession), { wrapper }).result.current).toEqual({ details: false, writes: false, unsupported: true, failed: false });
		expect(renderHook(() => usePRCommentWrites(pr, cloudSession), { wrapper }).result.current.canWrite).toBe(false);
		offering.features = ["pull-request-actions"];
		const guest = { ...cloudSession, cloud: { orgId: "org-1", shared: true } } as WorkspaceSession;
		expect(renderHook(() => useCloudPRAccess(guest), { wrapper }).result.current).toEqual({ details: true, writes: false, unsupported: false, failed: false });
		expect(renderHook(() => useCloudPRAccess({ id: "local-1" } as WorkspaceSession), { wrapper }).result.current).toEqual({ details: true, writes: true, unsupported: false, failed: false });
		// A read of the offering that failed is not a "no": the details are unavailable, and nothing is written.
		Object.assign(offering, { features: [], source: undefined, isError: true });
		expect(renderHook(() => useCloudPRAccess(cloudSession), { wrapper }).result.current).toEqual({ details: false, writes: false, unsupported: false, failed: true });
		// Still being read: pending, neither failed nor unsupported.
		Object.assign(offering, { isError: false });
		expect(renderHook(() => useCloudPRAccess(cloudSession), { wrapper }).result.current).toEqual({ details: false, writes: false, unsupported: false, failed: false });
		Object.assign(offering, { features: ["pull-request-actions"], source: "server", isError: false });
	});
});
