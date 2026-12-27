import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { PropsWithChildren } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noPRDetails } from "../lib/pr-display";
import { PR_DETAILS_LOAD_RETRIES, prDetailsRetryDelay, shouldRetryPRDetailsLoad, useLocalPRDetails, usePRDetailsLoad } from "./usePRDetailsLoad";
import { sessionScmSummaryQueryKey, type SessionPRSummary } from "./useSessionScmSummary";

type PostResult = { data?: unknown; error?: { error: string; code: string; message: string } };
const ok: PostResult = { data: {}, error: undefined };
const postMock = vi.fn(async (..._args: unknown[]): Promise<PostResult> => ok);
vi.mock("../lib/host-clients", () => ({ clientForSessionHost: () => ({ POST: postMock }) }));

const URL = "https://github.com/acme/repo/pull/7";
const pr = (url = URL): SessionPRSummary => ({
	...noPRDetails(),
	url,
	number: 7,
	title: "Fix dashboard",
	state: "merged",
	provider: "github",
	repo: "acme/repo",
	author: "ada",
	sourceBranch: "fix/dashboard",
	targetBranch: "main",
	headSha: "abc123",
	additions: 1,
	deletions: 0,
	changedFiles: 1,
	ci: { autoInjectCI: false, state: "unknown", failingChecks: [], checks: [] },
	review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] },
	mergeability: { state: "mergeable", reasons: [], prUrl: url, conflictFiles: [] },
	updatedAt: "2026-11-12T00:00:00Z",
});

const failure = (code: string): PostResult => ({ data: undefined, error: { error: "failed", code, message: `failed: ${code}` } });

function wrapperFor(client: QueryClient) {
	return ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

// The app's client turns retries off by default; the hook's own policy must win.
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

beforeEach(() => {
	postMock.mockReset();
	postMock.mockResolvedValue(ok);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("usePRDetailsLoad", () => {
	it("reads a PR's details once, then refreshes every session on the host that shows it", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const seed = (sessionId: string, prs: SessionPRSummary[], hostId?: string) => client.setQueryData(sessionScmSummaryQueryKey(sessionId, hostId), { prs, linkedPrs: [] });
		seed("sess-1", [pr()]);
		seed("sess-2", [pr()]);
		seed("sess-3", [pr("https://github.com/acme/repo/pull/8")]);
		seed("sess-4", [pr()], "remote-host");
		const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

		renderHook(() => usePRDetailsLoad(pr(), "sess-1"), { wrapper });

		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
		const invalidated = (sessionId: string, hostId?: string) => client.getQueryState(sessionScmSummaryQueryKey(sessionId, hostId))?.isInvalidated;
		await waitFor(() => expect(invalidated("sess-1")).toBe(true));
		expect(invalidated("sess-2")).toBe(true);
		// Another PR, or the same URL on another host, is not this read's.
		expect(invalidated("sess-3")).toBe(false);
		expect(invalidated("sess-4", "remote-host")).toBe(false);
	});

	it("retries a transient failure with backoff before saying the details are unavailable", async () => {
		vi.useFakeTimers();
		postMock.mockResolvedValue(failure("INTERNAL"));
		const { result } = renderHook(() => usePRDetailsLoad(pr(), "sess-1"), { wrapper: wrapperFor(newClient()) });

		await act(() => vi.advanceTimersByTimeAsync(0));
		expect(postMock).toHaveBeenCalledTimes(1);
		// Still trying: the view keeps its loading shape.
		expect(result.current).toBe(false);
		for (const [index, wait] of [2_000, 4_000, 8_000].entries()) {
			await act(() => vi.advanceTimersByTimeAsync(wait - 1));
			expect(postMock).toHaveBeenCalledTimes(index + 1);
			await act(() => vi.advanceTimersByTimeAsync(1));
			expect(postMock).toHaveBeenCalledTimes(index + 2);
		}
		expect(postMock).toHaveBeenCalledTimes(1 + PR_DETAILS_LOAD_RETRIES);
		// TanStack batches its notifications on a timer; vi.waitFor advances fake ones.
		await vi.waitFor(() => expect(result.current).toBe(true));
		// No more reads on their own once the retries are spent.
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(postMock).toHaveBeenCalledTimes(1 + PR_DETAILS_LOAD_RETRIES);
	});

	it("recovers when a retry reads the details", async () => {
		vi.useFakeTimers();
		postMock.mockResolvedValueOnce(failure("INTERNAL")).mockResolvedValue(ok);
		const client = newClient();
		client.setQueryData(sessionScmSummaryQueryKey("sess-1"), { prs: [pr()], linkedPrs: [] });
		const { result } = renderHook(() => usePRDetailsLoad(pr(), "sess-1"), { wrapper: wrapperFor(client) });

		await act(() => vi.advanceTimersByTimeAsync(2_000));
		expect(postMock).toHaveBeenCalledTimes(2);
		expect(result.current).toBe(false);
		// The summary is read again so the details show.
		expect(client.getQueryState(sessionScmSummaryQueryKey("sess-1"))?.isInvalidated).toBe(true);
	});

	it.each(["PR_NOT_FOUND", "SCM_UNSUPPORTED", "INVALID_PR"])("doesn't repeat a read the daemon answered with %s", async (code) => {
		postMock.mockResolvedValue(failure(code));
		const { result } = renderHook(() => usePRDetailsLoad(pr(), "sess-1"), { wrapper: wrapperFor(newClient()) });

		await waitFor(() => expect(result.current).toBe(true));
		expect(postMock).toHaveBeenCalledTimes(1);
	});

	it("tries again when a view showing the PR mounts after the reads failed", async () => {
		postMock.mockResolvedValue(failure("PR_NOT_FOUND"));
		const client = newClient();
		const first = renderHook(() => usePRDetailsLoad(pr(), "sess-1"), { wrapper: wrapperFor(client) });
		await waitFor(() => expect(first.result.current).toBe(true));
		first.unmount();

		postMock.mockResolvedValue(ok);
		const second = renderHook(() => usePRDetailsLoad(pr(), "sess-1"), { wrapper: wrapperFor(client) });
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
		await waitFor(() => expect(second.result.current).toBe(false));
	});

	it("reads nothing for a PR whose details are stored, or when the caller turns it off", async () => {
		const client = newClient();
		renderHook(() => usePRDetailsLoad({ ...pr(), detailsObservedAt: "2026-11-12T00:00:00Z" }, "sess-1"), { wrapper: wrapperFor(client) });
		renderHook(() => usePRDetailsLoad(pr("https://github.com/acme/repo/pull/9"), "sess-1", undefined, false), { wrapper: wrapperFor(client) });
		await act(async () => {});
		expect(postMock).not.toHaveBeenCalled();
	});
});

describe("local PR panel", () => {
	it("reads cached PRs again and keeps a failed revision isolated by session, host and URL", async () => {
		const old = { ...pr(), state: "open" as const, detailsObservedAt: "2026-12-01", mergeability: { ...pr().mergeability, state: "conflicting" as const } };
		const fresh = { ...old, headSha: "new", description: "Current", mergeability: pr().mergeability };
		postMock.mockResolvedValueOnce({ data: fresh }).mockResolvedValue(failure("INTERNAL"));
		const initialProps = { id: "one", host: "a", summary: old };
		const { result, rerender } = renderHook(({ id, host, summary }) => useLocalPRDetails(summary, id, host, true),
			{ initialProps, wrapper: wrapperFor(newClient()) });
		await waitFor(() => expect(result.current.pr?.mergeability.state).toBe("mergeable"));
		expect(result.current.pr?.headSha).toBe("new");
		rerender({ ...initialProps, summary: { ...old, headSha: "new" } });
		await waitFor(() => expect(result.current.failed).toBe(true));
		expect(result.current.pr?.description).toBe("Current");
		for (const change of [{ id: "two" }, { host: "b" }, { summary: { ...old, url: URL + "2" } }]) {
			rerender({ ...initialProps, ...change });
			await waitFor(() => expect(result.current.failed).toBe(true));
			expect(result.current.pr?.description).toBeUndefined();
		}
	});

	it("waits for the daemon retry hint across invalidations and recovers at reset", async () => {
		vi.useFakeTimers();
		const client = newClient();
		const limited = { ...failure("SCM_RATE_LIMITED").error!, details: { retryAfterSeconds: 30 } };
		postMock.mockResolvedValueOnce({ error: limited }).mockResolvedValue({ data: { ...pr(), detailsObservedAt: "2026-12-02" } });
		const { result } = renderHook(() => useLocalPRDetails(pr(), "s", undefined, true), { wrapper: wrapperFor(client) });
		await act(() => vi.advanceTimersByTimeAsync(1));
		expect(result.current.failed).toBe(true);
		await act(async () => { result.current.retry(); await client.invalidateQueries({ queryKey: ["pr-panel"] }); });
		await act(() => vi.advanceTimersByTimeAsync(29_998));
		expect(postMock).toHaveBeenCalledTimes(1);
		await act(() => vi.advanceTimersByTimeAsync(5));
		expect(postMock).toHaveBeenCalledTimes(2);
		expect(result.current.failed).toBe(false);
		expect(result.current.pr?.detailsObservedAt).toBe("2026-12-02");
	});
});

describe("PR details retry policy", () => {
	it("backs off 2 s, 4 s, 8 s and never waits more than 30 s", () => {
		expect([0, 1, 2, 3, 10].map(prDetailsRetryDelay)).toEqual([2_000, 4_000, 8_000, 16_000, 30_000]);
	});

	it("retries transient failures a bounded number of times, and permanent answers never", () => {
		const api = (code: string) => new Error("failed", { cause: { code } });
		expect(shouldRetryPRDetailsLoad(0, api("INTERNAL"))).toBe(true);
		// A network failure carries no daemon code.
		expect(shouldRetryPRDetailsLoad(0, new TypeError("Failed to fetch"))).toBe(true);
		expect(shouldRetryPRDetailsLoad(PR_DETAILS_LOAD_RETRIES - 1, api("INTERNAL"))).toBe(true);
		expect(shouldRetryPRDetailsLoad(PR_DETAILS_LOAD_RETRIES, api("INTERNAL"))).toBe(false);
		for (const code of ["INVALID_PR", "INVALID_JSON", "PR_NOT_FOUND", "SCM_UNSUPPORTED"]) {
			expect(shouldRetryPRDetailsLoad(0, api(code))).toBe(false);
		}
	});
});
