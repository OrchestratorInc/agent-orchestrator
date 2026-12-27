import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { CloudCpError } from "../lib/cloud-cp/errors";
import type { CloudCpPullRequestDetails } from "../lib/cloud-cp";
import { noPRDetails } from "../lib/pr-display";
import type { WorkspaceSession } from "../types/workspace";
import { mergeCloudPRDetails, useCloudPRAccess, useCloudPRDetails } from "./useCloudPRDetails";
import { usePRCommentWrites } from "./usePRCommentWrites";
import type { SessionPRSummary } from "./useSessionScmSummary";

const cloudCp = vi.hoisted(() => ({ baseUrl: "https://cloud.test", getPullRequestDetails: vi.fn(), postPullRequestComment: vi.fn(), resolvePullRequestThread: vi.fn() }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ client: cloudCp, ready: true, baseUrl: cloudCp.baseUrl }) }));
vi.mock("./useSendToSessionWorker", () => ({ useSendToSessionWorker: () => vi.fn() }));
const offering = vi.hoisted(() => ({ features: ["pull-request-actions"] as string[], source: "server" as string | undefined, isError: false }));
vi.mock("./useCloudOffering", () => ({ useCloudOffering: () => ({ features: offering.features, source: offering.source, isError: offering.isError }) }));

const pr = {
	...noPRDetails(), url: "https://github.com/o/r/pull/7", number: 7, title: "Menus", state: "open", provider: "github", repo: "o/r",
	author: "jo", sourceBranch: "menus", targetBranch: "main", headSha: "abc", additions: 1, deletions: 0, changedFiles: 1,
	ci: { state: "passing", failingChecks: [], checks: [], autoInjectCI: false }, updatedAt: "2026-12-01T00:00:00Z",
} as unknown as SessionPRSummary;

const details: CloudCpPullRequestDetails = {
	description: "Fixes the **menus**.", descriptionTruncated: false, labels: [{ name: "bug" }],
	requestedReviewers: [{ login: "octocat" }], commits: [{ sha: "abc", headline: "Fix menus" }], commitCount: 1,
	conversation: [{ id: "IC_1", author: "ci", isBot: true, body: "LGTM" }], createdAt: "2026-11-30T00:00:00Z",
	checks: [{ name: "test", status: "passed" }, { name: "lint", status: "failed", url: "https://ci/lint" }],
	threads: [{ id: "T_1", path: "a.ts", line: 3, resolved: false, comments: [{ id: "C_1", author: "octocat", isBot: false, body: "Nit", url: "https://github.com/o/r/pull/7#r1" }] }],
	detailsObservedAt: "2026-12-01T00:00:01Z",
};

const cloudSession = { id: "s-1", cloud: { orgId: "org-1" } } as unknown as WorkspaceSession;
const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>;

describe("useCloudPRDetails", () => {
	it("gives the PR the details the control plane read, in local AO's fields", async () => {
		cloudCp.getPullRequestDetails.mockResolvedValue(details);
		const { result } = renderHook(() => useCloudPRDetails(pr, cloudSession), { wrapper });
		await waitFor(() => expect(result.current.pr?.detailsObservedAt).toBe(details.detailsObservedAt));
		expect(cloudCp.getPullRequestDetails).toHaveBeenCalledWith("org-1", "s-1", 7, pr.url);
		expect(result.current.pr).toMatchObject({
			description: details.description, requestedReviewers: details.requestedReviewers, commitCount: 1, threads: details.threads,
			conversation: details.conversation, ci: { state: "passing", checks: details.checks },
		});
		expect(result.current.failed).toBe(false);
	});

	it("retains a failed revision only for the same control plane, organization and session", async () => {
		const client = new QueryClient();
		cloudCp.getPullRequestDetails.mockReset().mockResolvedValueOnce(details).mockRejectedValue(new Error("offline"));
		const { result, rerender } = renderHook(({ session, headSha }) => useCloudPRDetails({ ...pr, headSha }, session), {
			initialProps: { session: cloudSession, headSha: "abc" },
			wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(result.current.pr?.description).toBe(details.description));
		rerender({ session: cloudSession, headSha: "next" });
		await waitFor(() => expect(result.current.failed).toBe(true));
		expect(result.current.pr?.description).toBe(details.description);
		for (const session of [{ ...cloudSession, id: "s-2" }, { ...cloudSession, cloud: { ...cloudSession.cloud!, orgId: "org-2" } }]) {
			rerender({ session, headSha: "next" });
			await waitFor(() => expect(result.current.failed).toBe(true));
			expect(result.current.pr?.description).toBeUndefined();
		}
		cloudCp.baseUrl = "https://other.test";
		try {
			rerender({ session: cloudSession, headSha: "next" });
			await waitFor(() => expect(result.current.failed).toBe(true));
			expect(result.current.pr?.description).toBeUndefined();
		} finally {
			cloudCp.baseUrl = "https://cloud.test";
		}
	});

	it("holds Cloud reads through a rate limit and retries once at reset", async () => {
		vi.useFakeTimers();
		try {
			const client = new QueryClient();
			cloudCp.getPullRequestDetails.mockReset().mockRejectedValueOnce(new CloudCpError("limited", { status: 429, retryAfterMs: 15_000 })).mockResolvedValue(details);
			const { result, rerender } = renderHook((headSha) => useCloudPRDetails({ ...pr, headSha }, cloudSession), {
				initialProps: "abc",
				wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
			});
			await act(() => vi.advanceTimersByTimeAsync(1));
			expect(result.current.retryAt).toBe(Date.now() + 14_999);
			rerender("def");
			await act(() => vi.advanceTimersByTimeAsync(14_998));
			expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(1);
			await act(() => vi.advanceTimersByTimeAsync(3));
			expect(cloudCp.getPullRequestDetails).toHaveBeenCalledTimes(2);
			expect(result.current.failed).toBe(false);
			expect(result.current.pr?.description).toBe(details.description);
		} finally {
			vi.useRealTimers();
		}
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
