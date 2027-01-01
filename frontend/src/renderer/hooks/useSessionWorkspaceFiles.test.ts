import { cloudCpFetch } from "../lib/cloud-cp/renderer-client";
import { focusManager, QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isExpectedSentryError } from "../../../../packages/shared/telemetry/ao-error";
import { MANIFEST_MAX_FAILED_POLLS, manifestFailedPolls, manifestPollInterval, manifestPollingStopped } from "../lib/workspace-manifest-poll";
import { markApiError, reserveException } from "../lib/reported-errors";
import {
	WorkspaceRequestError,
	canKeepWorkspaceData,
	sessionArtifactFileQueryOptions,
	isMissingWorkspaceError,
	isStaleWorkspaceSnapshotError,
	isWorkspaceNotFoundError,
	clearMissingWorkspace,
	knownMissingWorkspace,
	recordWorkspaceResult,
	retryWorkspaceRead,
	sessionWorkspaceFileQueryOptions,
	sessionWorkspaceFilesQueryOptions,
	sessionWorkspaceSearchQueryOptions,
	sessionSourceFileQueryOptions,
	sessionSourceFileRevisionQueryOptions,
	updateSessionWorkspaceFile,
	workspaceFilesRefetchInterval,
} from "./useSessionWorkspaceFiles";

const { localGet, localPut, hostAGet, hostAPut, hostBGet, hostBPut, cloudGet } = vi.hoisted(() => ({
	localGet: vi.fn(), localPut: vi.fn(), hostAGet: vi.fn(), hostAPut: vi.fn(), hostBGet: vi.fn(), hostBPut: vi.fn(), cloudGet: vi.fn(),
}));

vi.mock("../lib/host-clients", () => ({
	clientForSessionHost: (hostId?: string) => {
		if (hostId === "host-a") return { GET: hostAGet, PUT: hostAPut };
		if (hostId === "cloud:org-1") return { GET: cloudGet };
		if (hostId === "host-b") return { GET: hostBGet, PUT: hostBPut };
		if (hostId) throw new Error(`Host ${hostId} is not connected`);
		return { GET: localGet, PUT: localPut };
	},
}));

beforeEach(() => {
	vi.clearAllMocks();
});

describe("workspaceFilesRefetchInterval", () => {
	it("polls only while workspace SSE is degraded", () => {
		expect(workspaceFilesRefetchInterval("connecting")).toBe(false);
		expect(workspaceFilesRefetchInterval("connected")).toBe(false);
		expect(workspaceFilesRefetchInterval("degraded")).toBe(30_000);
	});

	it("polls while Git-state enrichment is degraded", () => {
		expect(workspaceFilesRefetchInterval("connected", true)).toBe(30_000);
	});
});

describe("a Cloud session's manifest", () => {
	const manifest = { data: { sessionId: "s", files: [], truncated: false }, response: { status: 200 } };
	const timeout = { error: { code: "WORKER_TIMEOUT", message: "The worker did not answer in time." }, response: { status: 504 } };
	const options = sessionWorkspaceFilesQueryOptions("s", undefined, "cloud:org-1");
	let queryClient: QueryClient;
	const find = () => queryClient.getQueryCache().find({ queryKey: options.queryKey, exact: true });

	beforeEach(() => {
		vi.useFakeTimers();
		queryClient = new QueryClient({ defaultOptions: { queries: { refetchOnWindowFocus: false } } });
		queryClient.mount();
	});
	afterEach(() => {
		focusManager.setFocused(undefined);
		queryClient.unmount();
		queryClient.clear();
		vi.useRealTimers();
	});

	it("is read every five seconds, and a local or remote one is not", async () => {
		cloudGet.mockResolvedValue(manifest);
		const stop = new QueryObserver(queryClient, options as never).subscribe(() => undefined);
		await vi.advanceTimersByTimeAsync(10_100);
		expect(cloudGet).toHaveBeenCalledTimes(3);
		stop();
		expect(sessionWorkspaceFilesQueryOptions("s")).not.toHaveProperty("refetchInterval");
		expect(sessionWorkspaceFilesQueryOptions("s", undefined, "host-a")).not.toHaveProperty("refetchInterval");
	});

	it("backs off while it fails, stops, and is read again when the window regains focus", async () => {
		expect([0, 1, 2, 5, MANIFEST_MAX_FAILED_POLLS].map(manifestPollInterval)).toEqual([5_000, 10_000, 20_000, 160_000, false]);
		cloudGet.mockResolvedValue(timeout);
		const stop = new QueryObserver(queryClient, options as never).subscribe(() => undefined);
		await vi.advanceTimersByTimeAsync(14 * 60 * 60_000);
		expect(cloudGet).toHaveBeenCalledTimes(MANIFEST_MAX_FAILED_POLLS);
		expect(manifestPollingStopped(find())).toBe(true);

		cloudGet.mockResolvedValue(manifest);
		const refocus = async () => {
			focusManager.setFocused(false);
			focusManager.setFocused(true);
			await vi.advanceTimersByTimeAsync(0);
		};
		await refocus();
		expect(cloudGet).toHaveBeenCalledTimes(MANIFEST_MAX_FAILED_POLLS + 1);
		expect(manifestPollingStopped(find())).toBe(false);
		await refocus();
		expect(cloudGet).toHaveBeenCalledTimes(MANIFEST_MAX_FAILED_POLLS + 1);
		stop();
	});

	it("counts failures afresh for a query that was collected", async () => {
		cloudGet.mockResolvedValue(timeout);
		const read = () => queryClient.fetchQuery({ ...options, retry: false, staleTime: 0 } as never).catch(() => undefined);
		for (let i = 0; i < 20; i++) await read();
		cloudGet.mockResolvedValue(manifest);
		await read();
		expect(manifestFailedPolls(find()!)).toBe(0);
		queryClient.removeQueries({ queryKey: options.queryKey, exact: true });
		cloudGet.mockResolvedValue(timeout);
		await read();
		expect(manifestFailedPolls(find()!)).toBe(1);
	});
});

describe("retryWorkspaceRead", () => {
	it("retries a failed read three times, but never a 4xx answer, which would only fail again", () => {
		expect(retryWorkspaceRead(0, new Error("offline"))).toBe(true);
		expect(retryWorkspaceRead(2, new WorkspaceRequestError("busy", "INTERNAL", 500))).toBe(true);
		expect(retryWorkspaceRead(0, new WorkspaceRequestError("wait", "TOO_MANY_WORKER_REQUESTS", 429))).toBe(true);
		expect(retryWorkspaceRead(3, new Error("offline"))).toBe(false);
		expect(retryWorkspaceRead(0, new WorkspaceRequestError("moved", "WORKSPACE_REF_MOVED", 409))).toBe(false);
		expect(retryWorkspaceRead(0, new WorkspaceRequestError("gone", "WORKSPACE_BRANCH_NOT_FOUND", 404))).toBe(false);
	});
});

describe("expected workspace answers", () => {
	it("are not reported as crashes: a worktree not made yet or removed, a moved folder, a refreshed snapshot", () => {
		expect(isExpectedSentryError(new WorkspaceRequestError("not found", "SESSION_WORKSPACE_NOT_FOUND", 404))).toBe(true);
		expect(isExpectedSentryError(new WorkspaceRequestError("missing", "PROJECT_FOLDER_MISSING", 404))).toBe(true);
		expect(isExpectedSentryError(new WorkspaceRequestError("stale", "WORKSPACE_SNAPSHOT_STALE", 409))).toBe(true);
	});

	it("still reports the same code with another status, other codes, and uncoded failures", () => {
		expect(isExpectedSentryError(new WorkspaceRequestError("busy", "SESSION_WORKSPACE_NOT_FOUND", 500))).toBe(false);
		expect(isExpectedSentryError(new WorkspaceRequestError("denied", "SESSION_WORKSPACE_UNREADABLE", 409))).toBe(false);
		expect(isExpectedSentryError(new WorkspaceRequestError("offline"))).toBe(false);
	});

	it("names a session with no worktree on disk by exact code and status", () => {
		expect(isWorkspaceNotFoundError(new WorkspaceRequestError("not found", "SESSION_WORKSPACE_NOT_FOUND", 404))).toBe(true);
		expect(isWorkspaceNotFoundError(new WorkspaceRequestError("missing", "PROJECT_FOLDER_MISSING", 404))).toBe(false);
		expect(isWorkspaceNotFoundError(new WorkspaceRequestError("busy", "SESSION_WORKSPACE_NOT_FOUND", 500))).toBe(false);
		// Tree and search reads keep the daemon's answer as the cause.
		expect(isWorkspaceNotFoundError(new Error("Session workspace not found", { cause: { code: "SESSION_WORKSPACE_NOT_FOUND" } }))).toBe(true);
		expect(isWorkspaceNotFoundError(new Error("other", { cause: { code: "SESSION_NOT_FOUND" } }))).toBe(false);
	});
});

describe("missing workspace boundary", () => {
	it("requires the exact code and HTTP status", () => {
		expect(isMissingWorkspaceError(new WorkspaceRequestError("missing", "PROJECT_FOLDER_MISSING", 404))).toBe(true);
		expect(isMissingWorkspaceError(new WorkspaceRequestError("busy", "PROJECT_FOLDER_MISSING", 500))).toBe(false);
		expect(isMissingWorkspaceError(new WorkspaceRequestError("other", "OTHER_NOT_FOUND", 404))).toBe(false);
	});
	it("isolates the exact missing folder error by host and session", async () => {
		const error = { code: "PROJECT_FOLDER_MISSING", message: "missing" };
		hostAGet.mockResolvedValue({ error, response: new Response(null, { status: 404 }) });
		try {
			await expect(sessionWorkspaceFilesQueryOptions("session-1", undefined, "host-a").queryFn()).rejects.toMatchObject({ code: "PROJECT_FOLDER_MISSING" });
			await expect(sessionWorkspaceFilesQueryOptions("session-1", undefined, "host-a").queryFn()).rejects.toMatchObject({ code: "PROJECT_FOLDER_MISSING" });
			expect(hostAGet).toHaveBeenCalledTimes(1);
			expect(knownMissingWorkspace("session-1", "host-b")).toBeUndefined();
			expect(knownMissingWorkspace("session-2", "host-a")).toBeUndefined();
		} finally {
			clearMissingWorkspace("session-1", "host-a");
		}
	});

	it("ignores an old missing response after manual recovery starts", () => {
		const error = { code: "PROJECT_FOLDER_MISSING", message: "missing" };
		const sessionId = "stale-response";
		const epoch = 0;
		clearMissingWorkspace(sessionId);
		recordWorkspaceResult(sessionId, undefined, error, new Response(null, { status: 404 }), "missing", epoch);
		expect(knownMissingWorkspace(sessionId)).toBeUndefined();
	});
	it("expires a missing folder result so restored folders can be read again", async () => {
		const now = vi.spyOn(Date, "now");
		now.mockReturnValue(1_000);
		const sessionId = "restored-folder";
		try {
			recordWorkspaceResult(sessionId, undefined, { code: "PROJECT_FOLDER_MISSING", message: "missing" }, new Response(null, { status: 404 }), "missing");
			expect(knownMissingWorkspace(sessionId)?.code).toBe("PROJECT_FOLDER_MISSING");
			now.mockReturnValue(61_001);
			expect(knownMissingWorkspace(sessionId)).toBeUndefined();
		} finally {
			now.mockRestore();
			clearMissingWorkspace(sessionId);
		}
	});
});

it("recognizes only the typed stale snapshot conflict", () => {
	expect(isStaleWorkspaceSnapshotError(new WorkspaceRequestError("changed", "WORKSPACE_SNAPSHOT_STALE", 409))).toBe(true);
	expect(isStaleWorkspaceSnapshotError(new WorkspaceRequestError("busy", "WORKSPACE_SNAPSHOT_STALE", 500))).toBe(false);
});

describe("pull request file query keys", () => {
	const source = { kind: "pull_request", number: 42, url: "https://example.test/pull/42", label: "PR #42", snapshot: "head-2" } as const;

	it("hides cached pull request files when their revisions are no longer available", async () => {
		localGet.mockResolvedValue({ error: { code: "PR_SOURCE_UNAVAILABLE" }, response: new Response(null, { status: 404 }) });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const options = sessionSourceFileQueryOptions("demo", source, "file.txt");
		const error = await client.fetchQuery(options).catch((reason: Error) => reason);
		expect(error).toBeInstanceOf(Error);
		expect(canKeepWorkspaceData(error as Error)).toBe(false);
	});

	it("isolates detail and revision caches by snapshot", () => {
		expect(sessionSourceFileQueryOptions("session-1", source, "README.md").queryKey).toContain("head-2");
		expect(sessionSourceFileRevisionQueryOptions({ path: "README.md", scope: "combined", sessionId: "session-1", side: "after", source }).queryKey).toContain("head-2");
	});

	it("isolates one commit's detail and revision caches from the whole pull request", () => {
		const wholeDetail = sessionSourceFileQueryOptions("session-1", source, "README.md").queryKey;
		const commitDetail = sessionSourceFileQueryOptions("session-1", source, "README.md", undefined, "combined", "abc123").queryKey;
		expect(commitDetail).toContain("abc123");
		expect(commitDetail).not.toEqual(wholeDetail);
		const wholeRevision = sessionSourceFileRevisionQueryOptions({ path: "README.md", scope: "combined", sessionId: "session-1", side: "after", source }).queryKey;
		const commitRevision = sessionSourceFileRevisionQueryOptions({ commitSha: "abc123", path: "README.md", scope: "combined", sessionId: "session-1", side: "after", source }).queryKey;
		expect(commitRevision).toContain("abc123");
		expect(commitRevision).not.toEqual(wholeRevision);
	});
});

describe("workspace files on selected hosts", () => {
	it("keys path searches by host and limit and forwards cancellation", async () => {
		localGet.mockResolvedValue({ data: { results: [], truncated: false } });
		const controller = new AbortController();
		const search = sessionWorkspaceSearchQueryOptions("same-id", "app", "failed", undefined, 20);
		expect(search.queryKey).toEqual(["session-workspace-search", "same-id", "app", 20]);
		await search.queryFn({ signal: controller.signal });
		expect(localGet).toHaveBeenCalledWith(
			"/api/v1/sessions/{sessionId}/workspace/search",
			expect.objectContaining({
				params: { path: { sessionId: "same-id" }, query: { query: "app", limit: 20 } },
				signal: controller.signal,
			}),
		);
	});

	it("separates local, A, and B with the same session ID and reads from the selected host", async () => {
		const local = sessionWorkspaceFileQueryOptions("same-id", "src/app.ts");
		const a = sessionWorkspaceFileQueryOptions("same-id", "src/app.ts", "read failed", "combined", undefined, "host-a");
		const b = sessionWorkspaceFileQueryOptions("same-id", "src/app.ts", "read failed", "combined", undefined, "host-b");
		expect(new Set([JSON.stringify(local.queryKey), JSON.stringify(a.queryKey), JSON.stringify(b.queryKey)]).size).toBe(3);
		expect(sessionWorkspaceFilesQueryOptions("same-id", "load failed", "host-a").queryKey).toEqual(["session-workspace-files", "host-a", "same-id"]);
		expect(sessionWorkspaceFilesQueryOptions("same-id", "load failed", "host-b").queryKey).toEqual(["session-workspace-files", "host-b", "same-id"]);
		localGet.mockResolvedValue({ data: { path: "src/app.ts", content: "local" } });
		hostAGet.mockResolvedValue({ data: { path: "src/app.ts", content: "A" } });
		hostBGet.mockResolvedValue({ data: { path: "src/app.ts", content: "B" } });
		expect((await local.queryFn()).content).toBe("local");
		expect((await a.queryFn()).content).toBe("A");
		expect((await b.queryFn()).content).toBe("B");
		expect(localGet).toHaveBeenCalledTimes(1);
		expect(hostAGet).toHaveBeenCalledTimes(1);
		expect(hostBGet).toHaveBeenCalledTimes(1);
	});

	it("saves to A or B, never to local, and fails closed when the host is offline", async () => {
		hostAPut.mockResolvedValue({ data: { path: "src/app.ts", content: "A edit" } });
		hostBPut.mockResolvedValue({ data: { path: "src/app.ts", content: "B edit" } });
		const payload = { sessionId: "same-id", path: "src/app.ts", content: "edit", expectedFileFingerprint: "v1" };
		await updateSessionWorkspaceFile({ ...payload, hostId: "host-a" });
		await updateSessionWorkspaceFile({ ...payload, hostId: "host-b" });
		expect(hostAPut).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/workspace/file", expect.objectContaining({ params: { path: { sessionId: "same-id" } } }));
		expect(hostBPut).toHaveBeenCalledTimes(1);
		await expect(updateSessionWorkspaceFile({ ...payload, hostId: "offline" })).rejects.toThrow("not connected");
		await expect(sessionWorkspaceFileQueryOptions("same-id", "src/app.ts", "read failed", "combined", undefined, "offline").queryFn()).rejects.toThrow("not connected");
		expect(localPut).not.toHaveBeenCalled();
		expect(localGet).not.toHaveBeenCalled();
	});
});

describe("recordWorkspaceResult", () => {
	it("keeps API ownership so the query cache does not report the error again", () => {
		// Not an expected answer, so only the API ownership keeps it from a second report.
		const apiError = { code: "SERVICE_UNAVAILABLE", message: "Daemon busy" };
		markApiError(apiError);
		const typed = recordWorkspaceResult("session-owned", undefined, apiError, new Response(null, { status: 503 }), "fallback");
		expect(typed.expected).toBe(false);
		expect(reserveException(typed)).toBe(false);
	});

	it("still reports a failure with no API error behind it", () => {
		expect(reserveException(recordWorkspaceResult("session-unowned", undefined, undefined, undefined, "fallback"))).toBe(true);
	});
});

vi.mock("../lib/cloud-cp/renderer-client", () => ({ cloudCpFetch: vi.fn() }));

it.each([401, 403, 404, 503])("checks access before keeping a text artifact after HTTP %i", async (status) => {
	vi.mocked(cloudCpFetch).mockResolvedValue(new Response(null, { status }));
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const options = sessionArtifactFileQueryOptions("demo", "note.txt", "https://example.test/note.txt", "failed", true);
	const error = await client.fetchQuery(options).catch((reason: Error) => reason);
	expect(error).toBeInstanceOf(Error);
	expect(canKeepWorkspaceData(error as Error)).toBe(status === 503);
});
