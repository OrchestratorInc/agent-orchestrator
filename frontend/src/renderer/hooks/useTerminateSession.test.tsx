import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { STANDALONE_WORKSPACE_ID, type WorkspaceSession, type WorkspaceSummary } from "../types/workspace";
import { settingsQueryKey } from "./useSettings";
import { useUiStore } from "../stores/ui-store";
import { useArtifactCommentsStore } from "../stores/artifact-comments-store";
import { aoBridge } from "../lib/bridge";

const { createCloudClientMock, deleteSessionMock, postMock, remotePostMock } = vi.hoisted(() => ({
	createCloudClientMock: vi.fn(),
	deleteSessionMock: vi.fn(),
	postMock: vi.fn(),
	remotePostMock: vi.fn(),
}));

vi.mock("../lib/api-client", () => ({
	apiClient: { POST: postMock },
	apiErrorMessage: (_error: unknown, fallback: string) => fallback,
}));

vi.mock("./useCloudCp", () => ({
	createRendererCloudCpClient: createCloudClientMock,
}));
vi.mock("../lib/host-clients", () => ({
	clientForHost: (hostId: string) => ({ POST: (...args: unknown[]) => remotePostMock(hostId, ...args) }),
}));

vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));

import { useProjectTerminateSessionStates, useTerminateSession, useTerminateSessionState } from "./useTerminateSession";
import { remoteWorkspaceQueryKey, workspaceQueryKey } from "./useWorkspaceQuery";

const localSession: WorkspaceSession = {
	id: "session-1",
	workspaceId: "project-1",
	workspaceName: "Project",
	title: "Local worker",
	provider: "claude-code",
	status: "working",
	updatedAt: "2026-09-01T00:00:00Z",
	prs: [],
};

const session = {
	activity: { state: "active", lastActivityAt: "2026-06-10T00:00:00Z" },
	branch: "ao/sess-1",
	id: "sess-1",
	kanbanColumn: "building",
	kind: "worker",
	provider: "codex",
	prs: [],
	status: "working",
	terminalHandleId: "sess-1-terminal",
	title: "do the thing",
	updatedAt: "2026-06-10T00:00:00Z",
	workspaceId: "proj-1",
	workspaceName: "my-app",
} satisfies WorkspaceSession;

const workspaces: WorkspaceSummary[] = [
	{ id: "proj-1", kind: "single_repo", name: "my-app", path: "/repos/my-app", sessions: [session] },
];

function wrapper(queryClient: QueryClient) {
	return function Wrapper({ children }: { children: ReactNode }) {
		return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
	};
}

function newQueryClient() {
	const queryClient = new QueryClient({
		defaultOptions: { mutations: { retry: false }, queries: { retry: false } },
	});
	queryClient.setQueryData(workspaceQueryKey, workspaces);
	return queryClient;
}

beforeEach(() => {
	createCloudClientMock.mockReset();
	deleteSessionMock.mockReset().mockResolvedValue({ session: { id: "session-1", desiredState: "deleted" } });
	createCloudClientMock.mockReturnValue({ deleteSession: deleteSessionMock });
	postMock.mockReset().mockResolvedValue({ data: { ok: true }, error: undefined });
	remotePostMock.mockReset().mockResolvedValue({ data: { ok: true }, error: undefined });
});

describe("useTerminateSession", () => {
	it.each([true, false])("clears review state only after a successful cloud termination (success=%s)", async (succeeds) => {
		useUiStore.setState({ inspectorSessions: {} });
		useUiStore.getState().setCloudReviewSelection(localSession.id, "sibling", { scope: "committed", commitSha: "abc123" });
		useUiStore.getState().setCloudReviewRepository(localSession.id, "sibling");
		useUiStore.getState().setCloudReviewUi(localSession.id, "sibling", { filter: "src" });
		const before = useUiStore.getState().inspectorSessions[localSession.id];
		if (!succeeds) deleteSessionMock.mockRejectedValue(new Error("delete failed"));
		const queryClient = newQueryClient();
		queryClient.setQueryData(settingsQueryKey, { cloudControlPlaneUrl: "https://cp.example.com" });
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });
		await act(async () => {
			await result.current.mutateAsync({ ...localSession, cloud: { orgId: "org-1" } }).catch(() => undefined);
		});
		const after = useUiStore.getState().inspectorSessions[localSession.id];
		if (succeeds) {
			expect(after.cloudReviewSelection).toBeUndefined();
			expect(after.cloudReviewRepository).toBeUndefined();
			expect(after.cloudReviewUi).toBeUndefined();
		} else {
			expect(after).toBe(before);
		}
	});

	describe("published links of deleted artifacts", () => {
		const published = {
			...localSession,
			outputType: "artifact",
			artifactFiles: [{ id: "art-1", kind: "markdown", name: "a.md", path: "a.md", size: 1, updatedAt: "2026-09-01T00:00:00Z", shareUrl: "https://l/a" }],
		} satisfies WorkspaceSession;
		const archive = async (request: WorkspaceSession & { deleteArtifacts?: boolean }) => {
			const queryClient = newQueryClient();
			queryClient.setQueryData(settingsQueryKey, { cloudControlPlaneUrl: "https://cp.example.com" });
			const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });
			await act(async () => { await result.current.mutateAsync(request); });
		};
		const order: string[] = [];
		beforeEach(() => {
			order.length = 0;
			useUiStore.setState({ globalToasts: [] });
			vi.spyOn(aoBridge.cloudShare, "inspect").mockImplementation(async () => {
				order.push("inspect");
				return { name: "a.md", unsupported: false, fingerprint: "f", shareId: "share-1" };
			});
			vi.spyOn(aoBridge.cloudShare, "unpublish").mockImplementation(async () => { order.push("unpublish"); });
			vi.mocked(aoBridge.cloudShare.inspect).mockClear();
			vi.mocked(aoBridge.cloudShare.unpublish).mockClear();
			postMock.mockImplementation(async () => {
				order.push("kill");
				return { data: { ok: true, artifactsDeleted: true }, error: undefined };
			});
		});

		it("looks the links up, archives, then unpublishes them once the files are deleted", async () => {
			await archive({ ...published, deleteArtifacts: true });
			expect(order).toEqual(["inspect", "kill", "unpublish"]);
			expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/kill", { params: { path: { sessionId: "session-1" } }, body: { deleteArtifacts: true } });
			expect(aoBridge.cloudShare.inspect).toHaveBeenCalledWith({ sessionId: "session-1", path: "a.md", projectId: "project-1", artifactId: "art-1", baseUrl: "https://cp.example.com" }, { linkOnly: true });
			expect(aoBridge.cloudShare.unpublish).toHaveBeenCalledWith("https://cp.example.com", "share-1");
		});

		it("keeps the links of files the archive kept", async () => {
			await archive(published);
			postMock.mockResolvedValue({ data: { ok: true, artifactsDeleted: false }, error: undefined });
			await archive({ ...published, deleteArtifacts: true });
			expect(aoBridge.cloudShare.unpublish).not.toHaveBeenCalled();
		});

		it("warns that a link still works when it could not be unpublished", async () => {
			vi.mocked(aoBridge.cloudShare.unpublish).mockRejectedValue(new Error("signed out"));
			await archive({ ...published, deleteArtifacts: true });
			expect(useUiStore.getState().globalToasts.map((toast) => toast.title)).toContain("1 public link still works");
		});

		it("names each counted file and forgets only those once a daemon that keeps the others deletes them", async () => {
			const pruneSession = vi.spyOn(useArtifactCommentsStore.getState(), "pruneSession");
			const pruneArtifact = vi.spyOn(useArtifactCommentsStore.getState(), "pruneArtifact");
			onTestFinished(() => {
				pruneSession.mockRestore();
				pruneArtifact.mockRestore();
			});
			vi.mocked(aoBridge.cloudShare.inspect).mockImplementation(async (file) => ({ name: file.path, unsupported: false, fingerprint: "f", shareId: `share-${file.path}` }));
			const archiveCounted = () => archive({
				...published,
				artifactDeleteKeepsOtherFiles: true,
				artifactFiles: [
					{ ...published.artifactFiles[0], registered: true, deleteToken: "listed" },
					{ id: "art-2", kind: "markdown", name: "notes.md", path: "notes.md", size: 1, updatedAt: "2026-09-01T00:00:00Z", shareUrl: "https://l/notes" },
				],
				deleteArtifacts: true,
			});
			postMock.mockResolvedValueOnce({ data: { ok: true, artifactsDeleted: false }, error: undefined });
			await archiveCounted();
			expect(aoBridge.cloudShare.unpublish).not.toHaveBeenCalled();
			expect(pruneArtifact).not.toHaveBeenCalled();
			await archiveCounted();
			expect(postMock).toHaveBeenLastCalledWith("/api/v1/sessions/{sessionId}/kill", { params: { path: { sessionId: "session-1" } }, body: { deleteArtifactFiles: [{ path: "a.md", id: "art-1", deleteToken: "listed" }] } });
			expect(aoBridge.cloudShare.unpublish).toHaveBeenCalledExactlyOnceWith("https://cp.example.com", "share-a.md");
			expect(pruneSession).not.toHaveBeenCalled();
			expect(pruneArtifact).toHaveBeenCalledExactlyOnceWith("session-1", "a.md", undefined, "art-1", false);
		});

		it("leaves the comments and link of an artifact the daemon kept", async () => {
			const pruneArtifact = vi.spyOn(useArtifactCommentsStore.getState(), "pruneArtifact");
			onTestFinished(() => pruneArtifact.mockRestore());
			vi.mocked(aoBridge.cloudShare.inspect).mockImplementation(async (file) => ({ name: file.path, unsupported: false, fingerprint: "f", shareId: `share-${file.path}` }));
			postMock.mockResolvedValue({ data: { ok: true, artifactsDeleted: true, keptArtifactIds: ["art-1"] }, error: undefined });
			const file = published.artifactFiles[0];
			await archive({
				...published,
				artifactDeleteKeepsOtherFiles: true,
				artifactFiles: [
					{ ...file, registered: true, deleteToken: "one" },
					{ ...file, id: "art-2", name: "b.md", path: "b.md", registered: true, deleteToken: "two" },
				],
				deleteArtifacts: true,
			});
			expect(aoBridge.cloudShare.unpublish).toHaveBeenCalledExactlyOnceWith("https://cp.example.com", "share-b.md");
			expect(pruneArtifact).toHaveBeenCalledExactlyOnceWith("session-1", "b.md", undefined, "art-2", false);
		});
	});

	it.each([
		{ name: "a local session", request: {}, hostId: undefined },
		{ name: "a remote host's session", request: { hostId: "box" }, hostId: "box" },
		{ name: "a Cloud session", request: { cloud: { orgId: "org-1" } }, hostId: undefined },
	])("drops $name's comments only once its files are deleted", async ({ request, hostId }) => {
		const pruneSession = vi.spyOn(useArtifactCommentsStore.getState(), "pruneSession");
		onTestFinished(() => pruneSession.mockRestore());
		const queryClient = newQueryClient();
		queryClient.setQueryData(settingsQueryKey, { cloudControlPlaneUrl: "https://cp.example.com" });
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });
		const confirm = (artifactsDeleted: boolean) => {
			for (const post of [postMock, remotePostMock]) post.mockResolvedValue({ data: { ok: true, artifactsDeleted }, error: undefined });
			deleteSessionMock.mockResolvedValue({ session: { id: "session-1", desiredState: "deleted" }, artifactsDeleted });
		};
		confirm(false);
		await act(async () => { await result.current.mutateAsync({ ...localSession, ...request, deleteArtifacts: true }); });
		expect(pruneSession).not.toHaveBeenCalled();
		confirm(true);
		await act(async () => { await result.current.mutateAsync({ ...localSession, ...request, deleteArtifacts: true }); });
		expect(pruneSession).toHaveBeenCalledExactlyOnceWith("session-1", hostId);
	});

	it("routes local sessions to the local daemon", async () => {
		const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });

		await act(async () => result.current.mutateAsync(localSession));

		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/kill", {
			params: { path: { sessionId: "session-1" } },
		});
		expect(createCloudClientMock).not.toHaveBeenCalled();
	});

	it("isolates a pending remote kill from matching local and other-host session IDs", async () => {
		let finishKill: (() => void) | undefined;
		remotePostMock.mockImplementation(() => new Promise((resolve) => {
			finishKill = () => resolve({ data: { ok: true }, error: undefined });
		}));
		const queryClient = newQueryClient();
		for (const hostId of ["box-a", "box-b"]) {
			queryClient.setQueryData(remoteWorkspaceQueryKey(hostId), [{
				...workspaces[0], hostId, sessions: [{ ...session, hostId }],
			}]);
		}
		const remoteSession = { ...session, hostId: "box-b" };
		const { result } = renderHook(() => ({
			terminate: useTerminateSession(),
			local: useTerminateSessionState(session.id),
			boxA: useTerminateSessionState(session.id, "box-a"),
			boxB: useTerminateSessionState(session.id, "box-b"),
		}), { wrapper: wrapper(queryClient) });
		act(() => result.current.terminate.mutate(remoteSession));
		await waitFor(() => expect(result.current.boxB.isPending).toBe(true));
		expect(result.current.boxA.isPending).toBe(false);
		expect(result.current.local.isPending).toBe(false);
		expect(queryClient.getQueryData<WorkspaceSummary[]>(remoteWorkspaceQueryKey("box-b"))?.[0]?.sessions[0]?.isTerminated).toBe(true);
		expect(queryClient.getQueryData<WorkspaceSummary[]>(remoteWorkspaceQueryKey("box-a"))?.[0]?.sessions[0]?.isTerminated).toBeUndefined();
		expect(queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)?.[0]?.sessions[0]?.isTerminated).toBeUndefined();
		expect(remotePostMock).toHaveBeenCalledWith("box-b", "/api/v1/sessions/{sessionId}/kill", {
			params: { path: { sessionId: session.id } },
		});
		expect(postMock).not.toHaveBeenCalled();
		await act(async () => finishKill?.());
	});

	it("routes cloud sessions to their control-plane organization", async () => {
		const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
		queryClient.setQueryData(settingsQueryKey, { cloudControlPlaneUrl: "https://cp.example.com" });
		const cloudSession: WorkspaceSession = { ...localSession, cloud: { orgId: "org-1" } };
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });

		await act(async () => result.current.mutateAsync(cloudSession));

		expect(createCloudClientMock).toHaveBeenCalledWith("https://cp.example.com");
		expect(deleteSessionMock).toHaveBeenCalledWith("org-1", "session-1");
		expect(postMock).not.toHaveBeenCalled();
	});

	it.each([
		[true, []],
		[false, [expect.objectContaining({ title: "Session archived, artifacts kept", tone: "error" })]],
	])("asks the control plane to delete a cloud session's artifacts (confirmed=%s)", async (confirmed, toasts) => {
		useUiStore.setState({ globalToasts: [] });
		deleteSessionMock.mockResolvedValue({ session: { id: "session-1", desiredState: "deleted" }, artifactsDeleted: confirmed });
		const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
		queryClient.setQueryData(settingsQueryKey, { cloudControlPlaneUrl: "https://cp.example.com" });
		const cloudSession = { ...localSession, cloud: { orgId: "org-1" }, deleteArtifacts: true };
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });

		await act(async () => result.current.mutateAsync(cloudSession));

		expect(deleteSessionMock).toHaveBeenCalledWith("org-1", "session-1", { deleteArtifacts: true });
		expect(useUiStore.getState().globalToasts).toEqual(toasts);
	});

	it("fails closed when a cloud session has no configured control plane", async () => {
		const queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
		const cloudSession: WorkspaceSession = { ...localSession, cloud: { orgId: "org-1" } };
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });

		await expect(act(async () => result.current.mutateAsync(cloudSession))).rejects.toThrow(
			"The cloud control plane is not configured.",
		);
		expect(deleteSessionMock).not.toHaveBeenCalled();
		expect(postMock).not.toHaveBeenCalled();
	});

	// Success waits for the workspace refresh so a CDC/refetch cannot resurrect
	// the row after optimisticKillIds clears. The kill API itself has already
	// finished before onSuccess runs.
	it("refreshes workspaces after a successful kill", async () => {
		postMock.mockResolvedValue({ data: { ok: true }, error: undefined, response: { status: 200 } });
		const queryClient = newQueryClient();
		let refetchResolved = false;
		const { result } = renderHook(
			() => ({
				terminate: useTerminateSession(),
				workspaces: useQuery({
					queryKey: workspaceQueryKey,
					queryFn: async () => {
						await new Promise((resolve) => setTimeout(resolve, 40));
						refetchResolved = true;
						return workspaces.map((workspace) => ({
							...workspace,
							sessions: workspace.sessions.map((candidate) =>
								candidate.id === session.id
									? { ...candidate, isTerminated: true, status: "terminated" as const, kanbanColumn: "archive" as const }
									: candidate,
							),
						}));
					},
					initialData: workspaces,
					staleTime: Number.POSITIVE_INFINITY,
				}),
			}),
			{ wrapper: wrapper(queryClient) },
		);

		result.current.terminate.mutate(session);

		await waitFor(() => expect(result.current.terminate.isSuccess).toBe(true));
		expect(refetchResolved).toBe(true);
	});

	it("marks the killed session terminated in the cached board optimistically", async () => {
		postMock.mockResolvedValue({ data: { ok: true }, error: undefined, response: { status: 200 } });
		const queryClient = newQueryClient();
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });

		act(() => {
			result.current.mutate(session);
		});

		// Applied in onMutate — before the daemon round-trip finishes.
		await waitFor(() =>
			expect(queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)?.[0]?.sessions[0]).toMatchObject({
				id: "sess-1",
				isTerminated: true,
				kanbanColumn: "archive",
				status: "terminated",
			}),
		);
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
	});

	it("keeps the optimistic remove when a workspace refetch returns the live session", async () => {
		let resolveKill: (() => void) | undefined;
		postMock.mockImplementation(
			() =>
				new Promise((resolve) => {
					resolveKill = () => resolve({ data: { ok: true }, error: undefined, response: { status: 200 } });
				}),
		);
		const queryClient = newQueryClient();
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });

		act(() => {
			result.current.mutate(session);
		});
		await waitFor(() =>
			expect(queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)?.[0]?.sessions[0]?.isTerminated).toBe(
				true,
			),
		);

		// Simulate CDC/refetch writing a still-alive snapshot while kill is pending.
		const { applyOptimisticSessionKills } = await import("./optimistic-session-kills");
		queryClient.setQueryData(workspaceQueryKey, applyOptimisticSessionKills(workspaces));

		expect(queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey)?.[0]?.sessions[0]).toMatchObject({
			id: "sess-1",
			isTerminated: true,
		});

		await act(async () => {
			resolveKill?.();
		});
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
	});

	it("leaves the board untouched when the kill fails", async () => {
		postMock.mockResolvedValue({ data: undefined, error: { message: "nope" }, response: { status: 500 } });
		const queryClient = newQueryClient();
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });

		result.current.mutate(session);

		await waitFor(() => expect(result.current.isError).toBe(true));
		const cached = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey);
		expect(cached?.[0]?.sessions[0]?.isTerminated).toBeUndefined();
	});
});

describe("durable workspace cleanup feedback", () => {
	const setCleanup = (queryClient: QueryClient, workspaceCleanup: WorkspaceSession["workspaceCleanup"], workspaceCleanupReportOnly?: boolean) =>
		queryClient.setQueryData(workspaceQueryKey, [{
			...workspaces[0], sessions: [{ ...session, isTerminated: true, workspaceCleanup, workspaceCleanupReportOnly }],
		}]);
	const toasts = () => useUiStore.getState().globalToasts;
	const dirtyTitle = "Worktree has uncommitted changes. Retry cleanup after you save them.";
	const archive = async (queryClient: QueryClient) => {
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });
		await act(async () => { await result.current.mutateAsync(session); });
	};

	beforeEach(() => {
		useUiStore.getState().clearGlobalToast();
	});

	it("tracks pending cleanup and leaves settled outcomes out of the page state", async () => {
		const queryClient = new QueryClient();
		const queryFn = vi.fn().mockResolvedValue(workspaces);
		queryClient.setQueryDefaults(workspaceQueryKey, { queryFn });
		setCleanup(queryClient, "pending");
		const { result } = renderHook(() => ({
			session: useTerminateSessionState(session.id),
			project: useProjectTerminateSessionStates(workspaces[0].id),
		}), { wrapper: wrapper(queryClient) });
		expect(queryClient.getQueryCache().find({ queryKey: workspaceQueryKey })?.options.queryFn).toBe(queryFn);
		expect(queryFn).not.toHaveBeenCalled();
		expect(result.current.session.isPending).toBe(true);
		expect(result.current.project).toMatchObject([{ cleanupPending: true, error: null }]);
		for (const settled of ["failed", "preserved_dirty"] as const) {
			await act(async () => { setCleanup(queryClient, settled); });
			await waitFor(() => expect(result.current.session).toEqual({ error: null, isPending: false }));
			expect(result.current.project).toEqual([]);
		}
		expect(toasts()).toEqual([]);
	});

	it("reports a kept worktree once, when the archive that started the cleanup settles", async () => {
		const queryClient = newQueryClient();
		await archive(queryClient);
		setCleanup(queryClient, "pending");
		expect(toasts()).toEqual([]);

		setCleanup(queryClient, "preserved_dirty");
		setCleanup(queryClient, "preserved_dirty");

		await waitFor(() => expect(toasts()).toHaveLength(1));
		expect(toasts()[0]).toMatchObject({ title: dirtyTitle, body: "do the thing", tone: "info", action: { label: "Retry cleanup" } });
	});

	it("reports a failed teardown in the error tone", async () => {
		const queryClient = newQueryClient();
		await archive(queryClient);

		setCleanup(queryClient, "failed");

		await waitFor(() => expect(toasts()).toHaveLength(1));
		expect(toasts()[0]).toMatchObject({ title: "Workspace cleanup failed. Retry cleanup in project Scripts settings.", tone: "error" });
	});

	it("says nothing when the cleanup succeeds or a sweep recorded it", async () => {
		const queryClient = newQueryClient();
		await archive(queryClient);
		setCleanup(queryClient, "preserved_dirty", true);
		setCleanup(queryClient, "removed");
		setCleanup(queryClient, "preserved_dirty");
		expect(toasts()).toEqual([]);
	});

	it("retries from the notice, repeating it while the worktree stays dirty", async () => {
		const queryClient = newQueryClient();
		await archive(queryClient);
		setCleanup(queryClient, "preserved_dirty");
		await waitFor(() => expect(toasts()).toHaveLength(1));
		const first = toasts()[0];
		postMock.mockResolvedValueOnce({
			data: { ok: true, cleaned: [], alreadyGone: [], skipped: [{ sessionId: session.id, code: "dirty", reason: "workspace has uncommitted changes" }] },
			error: undefined,
		});

		await act(async () => { first.action?.run(); });

		await waitFor(() => expect(toasts()[0]?.nonce).not.toBe(first.nonce));
		expect(postMock).toHaveBeenLastCalledWith("/api/v1/sessions/cleanup", { params: { query: { project: "proj-1" } } });
		expect(toasts()).toHaveLength(1);
		expect(toasts()[0]).toMatchObject({ title: dirtyTitle });

		postMock.mockResolvedValueOnce({ data: { ok: true, cleaned: [session.id], alreadyGone: [], skipped: [] }, error: undefined });
		await act(async () => { toasts()[0].action?.run(); });

		await waitFor(() => expect(toasts().at(-1)).toMatchObject({ title: "Cleaned 1; skipped 0.", tone: "success" }));
	});

	it("says so when the retry itself fails", async () => {
		const queryClient = newQueryClient();
		await archive(queryClient);
		setCleanup(queryClient, "failed");
		await waitFor(() => expect(toasts()).toHaveLength(1));
		postMock.mockResolvedValueOnce({ data: undefined, error: { message: "nope" } });

		await act(async () => { toasts()[0].action?.run(); });

		await waitFor(() => expect(toasts().at(-1)).toMatchObject({ title: "Could not retry cleanup.", tone: "error" }));
	});

	it("reports why the retry was refused, not why the archive was", async () => {
		const queryClient = newQueryClient();
		await archive(queryClient);
		setCleanup(queryClient, "preserved_dirty");
		await waitFor(() => expect(toasts()).toHaveLength(1));
		postMock.mockResolvedValueOnce({
			data: { ok: true, cleaned: [], alreadyGone: [], skipped: [{ sessionId: session.id, code: "cleanup_script_failed", reason: "script failed" }] },
			error: undefined,
		});

		await act(async () => { toasts()[0].action?.run(); });

		await waitFor(() => expect(toasts()[0]).toMatchObject({ title: "Workspace cleanup failed. Retry cleanup in project Scripts settings.", tone: "error" }));
	});

	it("follows a remote archive through the host's session list and retries on that host", async () => {
		const queryClient = newQueryClient();
		const remoteSessions = [...remoteWorkspaceQueryKey("box-a"), "sessions"];
		const setRemoteCleanup = (workspaceCleanup: WorkspaceSession["workspaceCleanup"]) =>
			queryClient.setQueryData(remoteSessions, [{ id: session.id, isTerminated: true, workspaceCleanup }]);
		setRemoteCleanup("pending");
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });
		await act(async () => { await result.current.mutateAsync({ ...session, hostId: "box-a" }); });

		setRemoteCleanup("preserved_dirty");

		await waitFor(() => expect(toasts()).toHaveLength(1));
		remotePostMock.mockResolvedValueOnce({ data: { ok: true, cleaned: [session.id], alreadyGone: [], skipped: [] }, error: undefined });
		await act(async () => { toasts()[0].action?.run(); });
		await waitFor(() => expect(remotePostMock).toHaveBeenLastCalledWith("box-a", "/api/v1/sessions/cleanup", { params: { query: { project: "proj-1" } } }));
	});

	it("offers no retry for a standalone session, which has no project to sweep", async () => {
		const queryClient = newQueryClient();
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });
		await act(async () => { await result.current.mutateAsync({ ...session, workspaceId: STANDALONE_WORKSPACE_ID }); });

		setCleanup(queryClient, "failed");

		await waitFor(() => expect(toasts()).toHaveLength(1));
		expect(toasts()[0].action).toBeUndefined();
	});

	it("says nothing when a standalone agent's folder is kept, its only copy of the work", async () => {
		const queryClient = newQueryClient();
		const { result } = renderHook(() => useTerminateSession(), { wrapper: wrapper(queryClient) });
		await act(async () => { await result.current.mutateAsync({ ...session, workspaceId: STANDALONE_WORKSPACE_ID }); });
		setCleanup(queryClient, "pending");

		await act(async () => { setCleanup(queryClient, "preserved_dirty"); });
		await act(async () => { setCleanup(queryClient, "preserved_dirty"); });

		expect(toasts()).toEqual([]);
	});

	it("raises nothing for a cleanup a sweep recorded", async () => {
		const queryClient = new QueryClient();
		const sweep = (workspaceCleanup: WorkspaceSession["workspaceCleanup"]) => queryClient.setQueryData(workspaceQueryKey, [{
			...workspaces[0], sessions: [{ ...session, isTerminated: true, workspaceCleanup, workspaceCleanupReportOnly: true }],
		}]);
		sweep("preserved_dirty");
		const { result } = renderHook(() => ({
			session: useTerminateSessionState(session.id),
			project: useProjectTerminateSessionStates(workspaces[0].id),
		}), { wrapper: wrapper(queryClient) });
		expect(result.current.session).toEqual({ error: null, isPending: false });
		expect(result.current.project).toEqual([]);
		await act(async () => { sweep("pending"); });
		expect(result.current.session.isPending).toBe(false);
		expect(result.current.project).toEqual([]);
	});
});
