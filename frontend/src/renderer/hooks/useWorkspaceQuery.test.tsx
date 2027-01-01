import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider, focusManager, useQueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { appI18n } from "../i18n";
import type { WorkspaceSummary } from "../types/workspace";

const { captureRendererEventMock, cloudState, getMock, getProjectMock, getSessionMock, hasTrustedApiBaseUrlMock, listProjectsMock, listStandaloneAgentsMock, listSessionArtifactsMock, listSessionsMock, listSharedProjectSessionsMock, listSharedProjectsMock, remoteGetMock } = vi.hoisted(
	() => ({
		captureRendererEventMock: vi.fn().mockResolvedValue(undefined),
		cloudState: { userId: "guest-user", ready: false, org: undefined as { id: string } | undefined },
		getMock: vi.fn(),
		getSessionMock: vi.fn(),
		hasTrustedApiBaseUrlMock: vi.fn(() => true),
		listProjectsMock: vi.fn(),
		getProjectMock: vi.fn(),
		listStandaloneAgentsMock: vi.fn(),
		listSessionArtifactsMock: vi.fn(),
		listSessionsMock: vi.fn(),
		listSharedProjectSessionsMock: vi.fn(),
		listSharedProjectsMock: vi.fn(),
		remoteGetMock: vi.fn(),
	}),
);

vi.mock("../lib/api-client", () => ({
	apiClient: { GET: getMock },
	hasTrustedApiBaseUrl: hasTrustedApiBaseUrlMock,
}));

vi.mock("../lib/telemetry", () => ({ captureRendererEvent: captureRendererEventMock }));
vi.mock("../lib/host-clients", () => ({ clientForHost: () => ({ GET: remoteGetMock }), connectedHosts: () => [], subscribeConnectedHosts: () => () => undefined }));

vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({
		client: {
			getProject: getProjectMock,
			getSession: getSessionMock,
			// The projects list and the standalone agents list are read apart.
			listProjects: (orgId: string, query?: { standaloneAgents?: string }) =>
				query?.standaloneAgents === "only" ? listStandaloneAgentsMock(orgId, query) : listProjectsMock(orgId, query),
			listSessionArtifacts: listSessionArtifactsMock,
			listSessions: listSessionsMock,
			listSharedProjectSessions: listSharedProjectSessionsMock,
			listSharedProjects: listSharedProjectsMock,
		},
		ready: cloudState.ready,
		baseUrl: "https://cp.example.com",
		userId: cloudState.userId,
	}),
}));

vi.mock("./useCloudOrg", () => ({
	useCloudOrg: () => ({ org: cloudState.org, isLoading: false, error: undefined, ready: cloudState.ready }),
}));

import { CloudCpError, type CloudCpSession } from "../lib/cloud-cp";
import type { WorkspaceSession } from "../types/workspace";
import { forgetLinkedCloudProjects, retainLinkedCloudProject, SHARED_ARTIFACT_RETRY_MS, UNKNOWN_CLOUD_PROJECT_REFETCH_DEBOUNCE_MS, cloudProjectsQueryKey, cloudSessionsQueryKey, refetchCloudProjectsForUnknownSessions, refreshCloudSessionLifecycle, retryCloudArtifactFiles, seedCreatedFreestyleSession, toCloudWorkspace, sharedCloudWorkspacesQueryKey, useCloudSessionQuery, useSharedCloudWorkspacesQuery, useWorkspacePolling, useWorkspaceQuery, useWorkspaceScope, useWorkspaceSession, useWorkspaceTraySessions, workspaceQueryKey, workspaceQueryKeyForHost } from "./useWorkspaceQuery";
import { forgetSharedSessions, sessionWasSharedWithYou } from "../lib/shared-session-memory";

it("preserves the existing local and remote workspace cache keys", () => {
	expect(workspaceQueryKeyForHost()).toBe(workspaceQueryKey);
	expect(workspaceQueryKeyForHost("box-a")).toEqual(["remote-workspaces", "box-a"]);
});

function wrapper({ children }: { children: ReactNode }) {
	// The hook pins its own retry policy; retryDelay 0 keeps the error tests fast.
	const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
	return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

function respondWith(payload: {
	projects?: { data?: unknown; error?: unknown };
	sessions?: { data?: unknown; error?: unknown };
}) {
	getMock.mockImplementation(async (url: string) => {
		if (url === "/api/v1/projects") return payload.projects ?? { data: { projects: [] }, error: undefined };
		if (url === "/api/v1/sessions") return payload.sessions ?? { data: { sessions: [] }, error: undefined };
		throw new Error(`unexpected GET ${url}`);
	});
}

beforeEach(() => {
	captureRendererEventMock.mockClear();
	getMock.mockReset();
	hasTrustedApiBaseUrlMock.mockReset().mockReturnValue(true);
	cloudState.ready = false;
	cloudState.userId = "guest-user";
	cloudState.org = undefined;
	listProjectsMock.mockReset();
	getProjectMock.mockReset();
	listStandaloneAgentsMock.mockReset().mockResolvedValue({ items: [], page: { hasMore: false } });
	listSessionsMock.mockReset().mockResolvedValue({ items: [] });
	listSessionArtifactsMock.mockReset();
	listSharedProjectSessionsMock.mockReset();
	listSharedProjectsMock.mockReset().mockResolvedValue({ shared: [] });
	remoteGetMock.mockReset();
});

describe("cloud sessions shared with this person", () => {
	const sharedProject = {
		id: "p-shared", orgId: "org-owner", displayName: "shared", repositoryUrl: "https://github.com/acme/shared", defaultBranch: "main",
		config: {}, createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z",
	};
	const sharedSession = (id: string, artifactCount?: number) => ({
		id, orgId: "org-owner", projectId: "p-shared", kind: "worker", harness: "claude-code", displayName: id, status: "idle",
		activityState: "idle", isTerminated: false, prs: [], createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z",
		...(artifactCount === undefined ? {} : { artifactCount, artifactsUpdatedAt: "2026-08-02T00:00:00Z" }),
	});
	const artifact = (path: string) => ({ path, name: path, kind: "file", contentType: "text/markdown", size: 3, sha256: "a".repeat(64), updatedAt: "2026-08-02T00:00:00Z" });

	const sharedProjects = { shared: [{ grant: { role: "viewer" }, project: sharedProject, sharedByName: "Owner" }] };

	beforeEach(() => {
		cloudState.ready = true;
		listSharedProjectsMock.mockResolvedValue(sharedProjects);
	});

	it("reads each shared session's artifact files, so a guest sees them", async () => {
		listSharedProjectSessionsMock.mockResolvedValue({
			sessions: [sharedSession("with-files", 1), sharedSession("no-files", 0), sharedSession("older-control-plane")],
		});
		listSessionArtifactsMock.mockResolvedValue({ artifacts: [artifact("plan.md")] });

		const { result } = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper });

		await waitFor(() => expect(result.current.data).toBeDefined());
		await waitFor(() => expect(result.current.data![0]!.sessions.find((session) => session.id === "with-files")?.artifactFiles?.map((file) => file.path)).toEqual(["plan.md"]));
		const sessions = result.current.data![0]!.sessions;
		expect(sessions.find((session) => session.id === "with-files")?.cloud?.shared).toBe(true);
		expect(sessions.find((session) => session.id === "no-files")?.artifactFiles).toBeUndefined();
		expect(listSessionArtifactsMock).toHaveBeenCalledTimes(1);
		expect(listSessionArtifactsMock).toHaveBeenCalledWith("org-owner", "with-files", expect.anything());
	});

	it("lists shared projects without waiting for their artifact files, and adds the files once read", async () => {
		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("with-files", 1)] });
		let answer: (value: unknown) => void = () => undefined;
		listSessionArtifactsMock.mockReturnValue(new Promise((resolve) => { answer = resolve; }));
		const { result } = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.sessions).toHaveLength(1));
		expect(result.current.data![0]!.sessions[0]!.artifactFiles).toBeUndefined();
		answer({ artifacts: [artifact("plan.md")] });
		await waitFor(() => expect(result.current.data![0]!.sessions[0]!.artifactFiles).toHaveLength(1));
	});

	it("reads a missing shared list as nothing shared, but one project's 404 as a failure", async () => {
		const missing = new CloudCpError("Not found", { status: 404, code: "not_found" });
		listSharedProjectsMock.mockRejectedValueOnce(missing);
		const none = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper });
		await waitFor(() => expect(none.result.current.data).toEqual([]));
		none.unmount();
		listSharedProjectSessionsMock.mockRejectedValue(missing);
		const { result } = renderHook(() => ({ query: useSharedCloudWorkspacesQuery(), client: useQueryClient() }), { wrapper });
		await act(() => result.current.client.resetQueries({ queryKey: sharedCloudWorkspacesQueryKey }));
		await waitFor(() => expect(result.current.query.isError).toBe(true), { timeout: 5_000 });
		expect(result.current.query.data).toBeUndefined();
	});

	it("does not expose the previous user's shared sessions while the next account loads", async () => {
		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("previous")] });
		const { result, rerender } = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.id).toBe("previous"));
		cloudState.userId = "another-user";
		listSharedProjectsMock.mockResolvedValue({ shared: [] });
		rerender();
		expect(result.current.data).toBeUndefined();
		await waitFor(() => expect(result.current.data).toEqual([]));
	});

	it("remembers each session it listed as shared, for this account only", async () => {
		forgetSharedSessions();
		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("listed")] });

		const { result } = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper });

		await waitFor(() => expect(result.current.data).toBeDefined());
		expect(sessionWasSharedWithYou("https://cp.example.com", "guest-user", "listed")).toBe(true);
		expect(sessionWasSharedWithYou("https://cp.example.com", "someone-else", "listed")).toBe(false);
		expect(sessionWasSharedWithYou("https://cp.example.com", "guest-user", "never-listed")).toBe(false);
	});

	it("reads a session's failing files again a minute later, not on every refresh", async () => {
		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("with-files", 1)] });
		listSessionArtifactsMock.mockRejectedValue(new CloudCpError("The service is unavailable.", { status: 503, code: "unavailable" }));
		const now = vi.spyOn(Date, "now");
		const start = Date.now();
		try {
			const { result } = renderHook(() => ({ ...useSharedCloudWorkspacesQuery(), client: useQueryClient() }), { wrapper });
			await waitFor(() => expect(result.current.data).toBeDefined());
			const firstRead = listSessionArtifactsMock.mock.calls.length;
			expect(firstRead).toBeGreaterThan(0);
			await act(async () => { await result.current.refetch(); });
			expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBe(true);
			await act(async () => { await result.current.refetch(); });
			expect(listSessionArtifactsMock).toHaveBeenCalledTimes(firstRead);
			now.mockReturnValue(start + SHARED_ARTIFACT_RETRY_MS + 10_000);
			await act(async () => { await result.current.refetch(); });
			expect(listSessionArtifactsMock.mock.calls.length).toBeGreaterThan(firstRead);

			listSessionArtifactsMock.mockResolvedValue({ artifacts: [artifact("plan.md")] });
			await act(async () => {
				await retryCloudArtifactFiles(result.current.client, "https://cp.example.com", "org-owner", "with-files", true, "guest-user");
			});
			await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFiles?.[0]?.path).toBe("plan.md"));
			expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBeUndefined();
		} finally {
			now.mockRestore();
		}
	});

	it("clears the error and shows pending during a deferred shared retry", async () => {
		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("with-files", 1)] });
		listSessionArtifactsMock.mockRejectedValue(new CloudCpError("Unavailable", { status: 503, code: "unavailable" }));
		const { result } = renderHook(() => ({ ...useSharedCloudWorkspacesQuery(), client: useQueryClient() }), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBe(true));

		let resolveRetry: (value: { artifacts: ReturnType<typeof artifact>[] }) => void = () => undefined;
		listSessionArtifactsMock.mockReturnValue(new Promise((resolve) => { resolveRetry = resolve; }));
		act(() => {
			void retryCloudArtifactFiles(result.current.client, "https://cp.example.com", "org-owner", "with-files", true, "guest-user");
		});
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFilesPending).toBe(true));
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBeUndefined();

		await act(async () => { resolveRetry({ artifacts: [artifact("plan.md")] }); });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFiles?.[0]?.path).toBe("plan.md"));
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesPending).toBeUndefined();
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBeUndefined();
	});

	it("recovers project A's shared artifacts even while unrelated project B's session listing fails in the same org", async () => {
		const projectB = { ...sharedProject, id: "proj-b", orgId: "org-owner", name: "Project B" };
		listSharedProjectsMock.mockResolvedValue({
			shared: [
				{ grant: { role: "viewer" }, project: sharedProject, sharedByName: "Owner A" },
				{ grant: { role: "viewer" }, project: projectB, sharedByName: "Owner B" },
			],
		});
		listSharedProjectSessionsMock.mockImplementation(async (_orgId: string, projectId: string) => ({
			sessions: [projectId === "p-shared" ? sharedSession("with-files", 1) : { ...sharedSession("b-session", 0), projectId: "proj-b" }],
		}));
		listSessionArtifactsMock.mockRejectedValue(new CloudCpError("Unavailable", { status: 503, code: "unavailable" }));
		const { result } = renderHook(() => ({ ...useSharedCloudWorkspacesQuery(), client: useQueryClient() }), { wrapper });
		await waitFor(() => expect(result.current.data?.find((ws) => ws.id === "p-shared")?.sessions[0]?.artifactFilesError).toBe(true));

		let resolveA: (value: { artifacts: ReturnType<typeof artifact>[] }) => void = () => undefined;
		listSharedProjectSessionsMock.mockImplementation(async (_orgId: string, projectId: string) => {
			if (projectId === "proj-b") throw new CloudCpError("Project B down", { status: 503, code: "unavailable" });
			return { sessions: [sharedSession("with-files", 1)] };
		});
		listSessionArtifactsMock.mockReturnValue(new Promise((resolve) => { resolveA = resolve; }));
		act(() => {
			void retryCloudArtifactFiles(result.current.client, "https://cp.example.com", "org-owner", "with-files", true, "guest-user");
		});
		await waitFor(() => expect(listSharedProjectSessionsMock).toHaveBeenCalledWith("org-owner", "proj-b"));
		await waitFor(() => expect(listSessionArtifactsMock).toHaveBeenCalled());
		const pendingA = result.current.data?.find((ws) => ws.id === "p-shared")?.sessions[0];
		expect(pendingA?.artifactFilesPending).toBe(true);
		expect(pendingA?.artifactFilesError).toBeUndefined();

		await act(async () => { resolveA({ artifacts: [artifact("recovered.md")] }); });
		await waitFor(() => expect(result.current.data?.find((ws) => ws.id === "p-shared")?.sessions[0]?.artifactFiles?.[0]?.path).toBe("recovered.md"), { timeout: 5_000 });
		expect(result.current.data?.find((ws) => ws.id === "p-shared")?.sessions[0]?.artifactFilesError).toBeUndefined();
	});

	it("does not leak a failed shared artifact cooldown across guests in the same QueryClient", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
		const sharedWrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("with-files", 1)] });
		listSessionArtifactsMock.mockRejectedValue(new CloudCpError("Forbidden", { status: 403, code: "forbidden" }));
		const { result, rerender } = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper: sharedWrapper });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBe(true));
		const callsForGuest1 = listSessionArtifactsMock.mock.calls.length;

		cloudState.userId = "guest-two";
		listSessionArtifactsMock.mockResolvedValue({ artifacts: [artifact("guest-two.md")] });
		rerender();
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFiles?.[0]?.path).toBe("guest-two.md"));
		expect(listSessionArtifactsMock.mock.calls.length).toBeGreaterThan(callsForGuest1);
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBeUndefined();
	});

	it.each(["projects", "sessions"])("restores the shared artifact error when discovery exhausts retries for %s", async (listing) => {
		const sessions = { sessions: [sharedSession("with-files", 1)] };
		listSharedProjectSessionsMock.mockResolvedValue(sessions);
		listSessionArtifactsMock.mockRejectedValue(new CloudCpError("Unavailable", { status: 503, code: "unavailable" }));
		const { result } = renderHook(() => ({ ...useSharedCloudWorkspacesQuery(), client: useQueryClient() }), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBe(true));

		const list = listing === "projects" ? listSharedProjectsMock : listSharedProjectSessionsMock;
		list.mockClear().mockRejectedValue(new CloudCpError("Discovery down", { status: 503, code: "unavailable" }));
		listSessionArtifactsMock.mockClear();
		await act(async () => {
			await retryCloudArtifactFiles(result.current.client, "https://cp.example.com", "org-owner", "with-files", true, "guest-user");
		});
		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(list).toHaveBeenCalledTimes(2);
		expect(listSessionArtifactsMock).not.toHaveBeenCalled();
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBe(true);
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesPending).toBeUndefined();

		list.mockResolvedValue(listing === "projects" ? sharedProjects : sessions);
		listSessionArtifactsMock.mockResolvedValue({ artifacts: [artifact("recovered.md")] });
		await act(async () => {
			await retryCloudArtifactFiles(result.current.client, "https://cp.example.com", "org-owner", "with-files", true, "guest-user");
		});
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFiles?.[0]?.path).toBe("recovered.md"));
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBeUndefined();
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesPending).toBeUndefined();
		expect(list).toHaveBeenCalledTimes(3);
		expect(listSessionArtifactsMock).toHaveBeenCalledTimes(1);
	});

	it("omits deleted shared artifacts when remounting with artifactCount 0 in the same QueryClient", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
		const sharedWrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("with-files", 1)] });
		listSessionArtifactsMock.mockResolvedValue({ artifacts: [artifact("deleted.md")] });
		const first = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper: sharedWrapper });
		await waitFor(() => expect(first.result.current.data?.[0]?.sessions[0]?.artifactFiles?.[0]?.path).toBe("deleted.md"));
		first.unmount();
		client.removeQueries({ queryKey: sharedCloudWorkspacesQueryKey });

		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("with-files", 0)] });
		const second = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper: sharedWrapper });
		await waitFor(() => expect(second.result.current.data?.[0]?.sessions[0]?.id).toBe("with-files"));
		expect(second.result.current.data?.[0]?.sessions[0]?.artifactFiles).toBeUndefined();
	});

	it("shows empty for A when A reports zero artifacts while B's session listing fails", async () => {
		const projectB = { ...sharedProject, id: "proj-b", orgId: "org-owner", name: "Project B" };
		listSharedProjectsMock.mockResolvedValue({
			shared: [
				{ grant: { role: "viewer" }, project: sharedProject, sharedByName: "Owner A" },
				{ grant: { role: "viewer" }, project: projectB, sharedByName: "Owner B" },
			],
		});
		listSharedProjectSessionsMock.mockImplementation(async (_orgId: string, projectId: string) => ({
			sessions: [projectId === "p-shared" ? sharedSession("with-files", 1) : { ...sharedSession("b-session", 0), projectId: "proj-b" }],
		}));
		listSessionArtifactsMock.mockRejectedValue(new CloudCpError("Unavailable", { status: 503, code: "unavailable" }));
		const { result } = renderHook(() => ({ ...useSharedCloudWorkspacesQuery(), client: useQueryClient() }), { wrapper });
		await waitFor(() => expect(result.current.data?.find((ws) => ws.id === "p-shared")?.sessions[0]?.artifactFilesError).toBe(true));

		listSharedProjectSessionsMock.mockImplementation(async (_orgId: string, projectId: string) => {
			if (projectId === "proj-b") throw new CloudCpError("Project B down", { status: 503, code: "unavailable" });
			return { sessions: [sharedSession("with-files", 0)] };
		});
		act(() => {
			void retryCloudArtifactFiles(result.current.client, "https://cp.example.com", "org-owner", "with-files", true, "guest-user");
		});
		await waitFor(() => expect(result.current.data?.find((ws) => ws.id === "p-shared")?.sessions[0]?.artifactFiles).toEqual([]), { timeout: 5_000 });
		expect(result.current.data?.find((ws) => ws.id === "p-shared")?.sessions[0]?.artifactFilesPending).toBeUndefined();
		expect(result.current.data?.find((ws) => ws.id === "p-shared")?.sessions[0]?.artifactFilesError).toBeUndefined();
	});

	it.each(["projects", "sessions"])("keeps shared artifacts pending while automatic discovery retries %s", async (listing) => {
		const sessions = { sessions: [sharedSession("with-files", 1)] };
		listSharedProjectSessionsMock.mockResolvedValue(sessions);
		listSessionArtifactsMock.mockRejectedValue(new CloudCpError("Unavailable", { status: 503, code: "unavailable" }));
		const { result } = renderHook(() => ({ ...useSharedCloudWorkspacesQuery(), client: useQueryClient() }), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBe(true));

		let resumeDiscovery: () => void = () => undefined;
		const discovery = new Promise<void>((resolve) => { resumeDiscovery = resolve; });
		const list = listing === "projects" ? listSharedProjectsMock : listSharedProjectSessionsMock;
		const response = listing === "projects" ? sharedProjects : sessions;
		list.mockClear()
			.mockRejectedValueOnce(new CloudCpError("Transient", { status: 503, code: "unavailable" }))
			.mockReturnValueOnce(discovery.then(() => response));
		listSessionArtifactsMock.mockClear();
		let resolveA: (value: { artifacts: ReturnType<typeof artifact>[] }) => void = () => undefined;
		listSessionArtifactsMock.mockReturnValue(new Promise((resolve) => { resolveA = resolve; }));
		act(() => {
			void retryCloudArtifactFiles(result.current.client, "https://cp.example.com", "org-owner", "with-files", true, "guest-user");
		});
		await waitFor(() => {
			expect(list).toHaveBeenCalledTimes(2);
			expect(result.current.failureCount).toBe(1);
		});
		expect(listSessionArtifactsMock).not.toHaveBeenCalled();
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBeUndefined();
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesPending).toBe(true);

		await act(async () => { resumeDiscovery(); });
		await waitFor(() => expect(listSessionArtifactsMock).toHaveBeenCalledTimes(1));
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesPending).toBe(true);
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBeUndefined();

		await act(async () => { resolveA({ artifacts: [artifact("after-retry.md")] }); });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFiles?.[0]?.path).toBe("after-retry.md"));
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesPending).toBeUndefined();
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBeUndefined();
		expect(list).toHaveBeenCalledTimes(2);
		expect(listSessionArtifactsMock).toHaveBeenCalledTimes(1);
	});

	it("ignores a late artifact read that finishes after a zero-count refresh", async () => {
		let resolveLate: (value: { artifacts: ReturnType<typeof artifact>[] }) => void = () => undefined;
		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("with-files", 1)] });
		listSessionArtifactsMock.mockReturnValue(new Promise((resolve) => { resolveLate = resolve; }));
		const { result } = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper });
		await waitFor(() => expect(listSessionArtifactsMock).toHaveBeenCalledTimes(1));

		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("with-files", 0)] });
		await act(async () => { await result.current.refetch(); });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFiles).toBeUndefined());

		await act(async () => { resolveLate({ artifacts: [artifact("stale.md")] }); });
		expect(result.current.data?.[0]?.sessions[0]?.artifactFiles).toBeUndefined();
		expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBeUndefined();
	});

	it("ignores a stale zero-count session listing that resolves after a newer listing loaded files", async () => {
		const projectB = { ...sharedProject, id: "proj-b", orgId: "org-owner", name: "Project B" };
		listSharedProjectsMock.mockResolvedValue({
			shared: [
				{ grant: { role: "viewer" }, project: sharedProject, sharedByName: "Owner A" },
				{ grant: { role: "viewer" }, project: projectB, sharedByName: "Owner B" },
			],
		});
		let aCalls = 0;
		let resolveStaleA: (value: { sessions: ReturnType<typeof sharedSession>[] }) => void = () => undefined;
		listSharedProjectSessionsMock.mockImplementation(async (_orgId: string, projectId: string) => {
			if (projectId === "proj-b") {
				if (aCalls === 1) throw new CloudCpError("Transient", { status: 503, code: "unavailable" });
				return { sessions: [{ ...sharedSession("b-session", 0), projectId: "proj-b" }] };
			}
			aCalls += 1;
			if (aCalls === 1) return new Promise((resolve) => { resolveStaleA = resolve; });
			return { sessions: [sharedSession("with-files", 1)] };
		});
		listSessionArtifactsMock.mockResolvedValue({ artifacts: [artifact("new.md")] });

		const { result } = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper });
		await waitFor(() => expect(result.current.data?.find((ws) => ws.id === "p-shared")?.sessions[0]?.artifactFiles?.[0]?.path).toBe("new.md"), { timeout: 5_000 });

		await act(async () => { resolveStaleA({ sessions: [sharedSession("with-files", 0)] }); });
		expect(result.current.data?.find((ws) => ws.id === "p-shared")?.sessions[0]?.artifactFiles?.[0]?.path).toBe("new.md");
	});

	it("ignores a cancelled background poll so manual Retry still reads artifact files", async () => {
		const sessions = { sessions: [sharedSession("with-files", 1)] };
		listSharedProjectSessionsMock.mockResolvedValue(sessions);
		listSessionArtifactsMock.mockRejectedValue(new CloudCpError("Unavailable", { status: 503, code: "unavailable" }));
		const { result } = renderHook(() => ({ ...useSharedCloudWorkspacesQuery(), client: useQueryClient() }), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFilesError).toBe(true));

		let resolvePollProjects: (value: typeof sharedProjects) => void = () => undefined;
		let resolveManualSessions: (value: typeof sessions) => void = () => undefined;
		let sessionCalls = 0;
		listSharedProjectsMock.mockClear().mockReturnValueOnce(new Promise((resolve) => { resolvePollProjects = resolve; }));
		const poll = result.current.refetch();
		await waitFor(() => expect(listSharedProjectsMock).toHaveBeenCalledTimes(1));

		listSharedProjectsMock.mockResolvedValue(sharedProjects);
		listSharedProjectSessionsMock.mockImplementation(() => {
			sessionCalls += 1;
			if (sessionCalls === 1) return new Promise((resolve) => { resolveManualSessions = resolve; });
			return Promise.reject(new CloudCpError("Stale 503", { status: 503, code: "unavailable" }));
		});
		listSessionArtifactsMock.mockClear().mockResolvedValue({ artifacts: [artifact("manual.md")] });
		act(() => {
			void retryCloudArtifactFiles(result.current.client, "https://cp.example.com", "org-owner", "with-files", true, "guest-user");
		});
		await waitFor(() => expect(sessionCalls).toBe(1));

		await act(async () => { resolvePollProjects(sharedProjects); });
		await act(async () => { resolveManualSessions(sessions); await poll.catch(() => undefined); });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFiles?.[0]?.path).toBe("manual.md"));
		expect(sessionCalls).toBe(1);
		expect(listSessionArtifactsMock).toHaveBeenCalledTimes(1);
	});

	it("keeps a shared session's last files when a newer version can't be read", async () => {
		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("with-files", 1)] });
		listSessionArtifactsMock.mockResolvedValue({ artifacts: [artifact("plan.md")] });
		const { result } = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.artifactFiles?.map((file) => file.path)).toEqual(["plan.md"]));

		listSharedProjectSessionsMock.mockResolvedValue({
			sessions: [{ ...sharedSession("with-files", 2), displayName: "with-files v2", artifactsUpdatedAt: "2026-08-03T00:00:00Z" }],
		});
		listSessionArtifactsMock.mockRejectedValue(new CloudCpError("The service is unavailable.", { status: 503, code: "unavailable" }));
		await act(async () => { await result.current.refetch(); });
		await waitFor(() => expect(result.current.data?.[0]?.sessions[0]?.title).toBe("with-files v2"));
		expect(listSessionArtifactsMock).toHaveBeenCalledTimes(3);
		expect(result.current.data?.[0]?.sessions[0]?.artifactFiles?.map((file) => file.path)).toEqual(["plan.md"]);
	});

	it("still lists a shared session whose files cannot be read", async () => {
		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [sharedSession("with-files", 1)] });
		listSessionArtifactsMock.mockRejectedValue(new CloudCpError("You do not have access to this organization.", { status: 403, code: "forbidden" }));

		const { result } = renderHook(() => useSharedCloudWorkspacesQuery(), { wrapper });

		await waitFor(() => expect(result.current.data).toBeDefined(), { timeout: 3000 });
		const session = result.current.data![0]!.sessions[0]!;
		expect(session.id).toBe("with-files");
		expect(session.artifactFiles).toBeUndefined();
	});
});

describe("useWorkspaceQuery", () => {
	it.each(["pending", "failed", "removed"])("keeps local workspace cleanup state %s", async (workspaceCleanup) => {
		respondWith({
			projects: { data: { projects: [{ id: "p1", name: "Project", path: "/tmp/project" }] } },
			sessions: { data: { sessions: [{ id: "s1", projectId: "p1", harness: "codex", status: "working", statusReadiness: "ready",
				activity: { state: "idle", lastActivityAt: "2026-01-01T00:00:00Z" }, isTerminated: true, workspaceCleanup, prs: [] }] } },
		});
		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		expect(result.current.data?.[0].sessions[0].workspaceCleanup).toBe(workspaceCleanup);
	});

	it.each(["checking", "unavailable"] as const)("does not expose unverified activity while %s", async (statusReadiness) => {
		respondWith({
			projects: { data: { projects: [{ id: "p1", name: "Project", path: "/tmp/project" }] } },
			sessions: { data: { sessions: [{ id: "s1", projectId: "p1", harness: "codex", status: "working", statusReadiness,
				activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" }, updatedAt: "2026-01-01T00:00:00Z", prs: [] }] } },
		});
		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		expect(result.current.data?.[0].sessions[0]).toMatchObject({ status: "unknown", statusReadiness });
		expect(result.current.data?.[0].sessions[0].activity).toBeUndefined();
		expect(captureRendererEventMock).not.toHaveBeenCalled();
	});

	it("keeps each artifact's inline URL, which the chat frames an HTML artifact from", async () => {
		const inlineUrl = "http://ao-inline-artifact.x.localhost:3001/q3/report.html";
		respondWith({
			projects: { data: { projects: [{ id: "p1", name: "Project", path: "/tmp/project" }] } },
			sessions: { data: { sessions: [{ id: "s1", projectId: "p1", harness: "codex", status: "working", statusReadiness: "ready",
				activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" }, updatedAt: "2026-01-01T00:00:00Z", prs: [],
				artifactFiles: [{ path: "q3/report.html", name: "report.html", kind: "html", size: 12, updatedAt: "2026-01-01T00:00:00Z", inlineUrl }] }] } },
		});
		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		expect(result.current.data?.[0].sessions[0].artifactFiles?.[0]).toMatchObject({ path: "q3/report.html", inlineUrl });
	});

	it("keeps a published artifact's public link, which the Artifacts list marks it by", async () => {
		const shareUrl = "https://viewer.test/artifact/abc";
		respondWith({
			projects: { data: { projects: [{ id: "p1", name: "Project", path: "/tmp/project" }] } },
			sessions: { data: { sessions: [{ id: "s1", projectId: "p1", harness: "codex", status: "working", statusReadiness: "ready",
				activity: { state: "active", lastActivityAt: "2026-01-01T00:00:00Z" }, updatedAt: "2026-01-01T00:00:00Z", prs: [],
				artifactFiles: [
					{ path: "poem.html", name: "poem.html", kind: "html", size: 12, updatedAt: "2026-01-01T00:00:00Z", shareUrl, shareAccess: "anyone" },
					{ path: "notes.md", name: "notes.md", kind: "markdown", size: 3, updatedAt: "2026-01-01T00:00:00Z" },
				] }] } },
		});
		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		const [published, unshared] = result.current.data?.[0].sessions[0].artifactFiles ?? [];
		// With who it opens for, as recorded, so its mark is right before the link list is read.
		expect(published).toMatchObject({ path: "poem.html", shareUrl, shareAccess: "anyone" });
		expect(unshared).not.toHaveProperty("shareUrl");
		expect(unshared).not.toHaveProperty("shareAccess");
	});

	it("rejects workspace reads while the daemon base URL is untrusted", async () => {
		hasTrustedApiBaseUrlMock.mockReturnValue(false);

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });

		await waitFor(() => expect(result.current.isError).toBe(true));
		expect(result.current.error).toEqual(new Error("Orchestrator daemon API is not ready"));
		expect(getMock).not.toHaveBeenCalled();
	});

	it("fetches as soon as the daemon is ready instead of waiting out a retry backoff", async () => {
		hasTrustedApiBaseUrlMock.mockReturnValue(false);
		respondWith({ projects: { data: { projects: [{ id: "p1", name: "Project", path: "/p" }] } } });
		const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 60_000 } } });
		const slowRetryWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper: slowRetryWrapper });
		await waitFor(() => expect(result.current.failureCount).toBe(1));

		hasTrustedApiBaseUrlMock.mockReturnValue(true);
		void queryClient.invalidateQueries({ queryKey: workspaceQueryKey }, { cancelRefetch: false });

		await waitFor(() => expect(result.current.isSuccess).toBe(true), { timeout: 1_000 });
		expect(result.current.data?.[0]).toMatchObject({ id: "p1" });
	});

	it("maps projects and their sessions, applying provider/status/title fallbacks", async () => {
		respondWith({
			projects: {
				data: {
					projects: [
						{
							id: "proj-1",
							name: "my-app",
							path: "/home/me/my-app",
							orchestratorAgent: "codex",
						},
					],
				},
				error: undefined,
			},
			sessions: {
				data: {
					sessions: [
						{
							id: "sess-1",
							projectId: "proj-1",
							terminalHandleId: "term-1",
							terminalGeneration: "launch-2",
							displayName: "fix-bug",
							issueId: "github:acme/project-one#42",
							harness: "claude-code",
							roleAgent: "codex",
							reviewerHarness: "agy",
							branch: "qa/modal-worker",
							status: "mergeable",
							scmStatus: "review_pending",
							kanbanColumn: "ready",
							displayStatus: "Mergeable",
							isTerminated: false,
							autoInjectReview: false,
							autoInjectCI: false,
							activity: { state: "idle", lastActivityAt: "2026-06-10T15:30:00Z" },
							lastUserMessageAt: "2026-06-10T16:10:00Z",
							updatedAt: "2026-06-10T16:15:04Z",
						},
						{
							// Unknown harness/status and no displayName/issueId: falls back
							// to codex / unknown / the session id.
							id: "sess-2",
							projectId: "proj-1",
							harness: "mystery-agent",
							reviewerHarness: "mystery-reviewer",
							status: "bogus",
							isTerminated: false,
							updatedAt: "2026-06-10T16:15:04Z",
						},
						// Belongs to another project; must not leak into proj-1.
						{ id: "sess-3", projectId: "proj-2", isTerminated: false, updatedAt: "2026-06-10T16:15:04Z" },
					],
				},
				error: undefined,
			},
		});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));

		const [workspace] = result.current.data ?? [];
		expect(workspace).toMatchObject({
			id: "proj-1",
			name: "my-app",
			path: "/home/me/my-app",
			orchestratorAgent: "codex",
		});
		expect(workspace.sessions).toHaveLength(2);
		expect(workspace.sessions[0]).toMatchObject({
			id: "sess-1",
			terminalHandleId: "term-1",
			terminalGeneration: "launch-2",
			title: "fix-bug",
			issueId: "github:acme/project-one#42",
			provider: "claude-code",
			roleAgent: "codex",
			reviewerHarness: "agy",
			branch: "qa/modal-worker",
			status: "mergeable",
			scmStatus: "review_pending",
			kanbanColumn: "ready",
			displayStatus: "Mergeable",
			activity: { state: "idle", lastActivityAt: "2026-06-10T15:30:00Z" },
			lastUserMessageAt: "2026-06-10T16:10:00Z",
			autoInjectReview: false,
			autoInjectCI: false,
		});
		expect(workspace.sessions[1]).toMatchObject({
			id: "sess-2",
			title: "sess-2",
			provider: "codex",
			roleAgent: undefined,
			reviewerHarness: undefined,
			status: "unknown",
			branch: undefined,
			autoInjectReview: true,
			autoInjectCI: true,
		});
		expect(captureRendererEventMock).toHaveBeenCalledWith("ao.renderer.session_state_unknown", {
			field: "status",
			reason: "unrecognized",
		});
		expect(captureRendererEventMock).toHaveBeenCalledWith("ao.renderer.session_state_unknown", {
			field: "activity",
			reason: "missing",
		});
	});

	it("preserves scratch projects and leaves branchless scratch sessions branchless", async () => {
		respondWith({
			projects: {
				data: {
					projects: [
						{
							id: "scratch",
							name: "Scratch",
							kind: "scratch",
							path: "/home/me/.ao/scratch/default",
						},
					],
				},
				error: undefined,
			},
			sessions: {
				data: {
					sessions: [
						{
							id: "scratch-worker-1",
							projectId: "scratch",
							harness: "codex",
							status: "working",
							isTerminated: false,
							updatedAt: "2026-06-10T16:15:04Z",
						},
					],
				},
				error: undefined,
			},
		});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));

		expect(result.current.data?.[0]).toMatchObject({
			id: "scratch",
			kind: "scratch",
		});
		expect(result.current.data?.[0].sessions[0]).toMatchObject({
			id: "scratch-worker-1",
			branch: undefined,
		});
	});

	it("falls back to the direct session read while the workspace list has not caught up", async () => {
		getMock.mockImplementation(async (url: string, options?: { params?: { path?: { sessionId?: string } } }) => {
			if (url === "/api/v1/projects") {
				return {
					data: {
						projects: [{ id: "proj-1", name: "workspace3", path: "/tmp/workspace3", orchestratorAgent: "codex" }],
					},
					error: undefined,
				};
			}
			if (url === "/api/v1/sessions") {
				return { data: { sessions: [] }, error: undefined };
			}
			if (url === "/api/v1/sessions/{sessionId}") {
				expect(options?.params?.path?.sessionId).toBe("sess-orch");
				return {
					data: {
						session: {
							id: "sess-orch",
							projectId: "proj-1",
							displayName: "orchestrate",
							harness: "codex",
							kind: "orchestrator",
							mode: "tui",
							status: "working",
							kanbanColumn: "building",
							displayStatus: "Working",
							autoInjectReview: true,
							autoInjectCI: true,
							autoReviewEnabled: false,
							isPinned: false,
							isTerminated: false,
							terminateOnPrMerge: false,
							prs: [],
							activity: { state: "idle", lastActivityAt: "2026-09-04T10:00:00Z" },
							createdAt: "2026-09-04T10:00:00Z",
							updatedAt: "2026-09-04T10:00:01Z",
						},
					},
					error: undefined,
				};
			}
			throw new Error(`unexpected GET ${url}`);
		});

		const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
		const localWrapper = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);

		const { result } = renderHook(() => useWorkspaceSession("sess-orch"), { wrapper: localWrapper });

		await waitFor(() => expect(result.current.data?.id).toBe("sess-orch"));
		expect(result.current.data).toMatchObject({
			id: "sess-orch",
			workspaceId: "proj-1",
			workspaceName: "workspace3",
			title: "orchestrate",
			provider: "codex",
			kind: "orchestrator",
		});
		await waitFor(() => {
			const cached = queryClient.getQueryData<WorkspaceSummary[]>(workspaceQueryKey);
			expect(Array.isArray(cached)).toBe(true);
			expect(cached?.[0]?.sessions.some((session: { id: string }) => session.id === "sess-orch")).toBe(true);
		});
	});

	it("groups projectless sessions in Scratchpad after projects", async () => {
		respondWith({
			projects: { data: { projects: [{ id: "proj-1", name: "my-app", path: "/p" }] }, error: undefined },
			sessions: {
				data: {
					sessions: [
						{
							id: "standalone-1",
							displayName: "Research",
							provisionState: "failed",
							provisionError: "Agent failed to start",
							provisionSteps: [{ id: "agent", status: "running", startedAt: "2026-06-10T16:15:00Z" }],
							harness: "codex",
							status: "working",
							isTerminated: false,
							updatedAt: "2026-06-10T16:15:04Z",
						},
					],
				},
				error: undefined,
			},
		});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));

		expect(result.current.data?.map((workspace) => workspace.id)).toEqual(["proj-1", "__standalone__"]);
		expect(result.current.data?.[1]).toMatchObject({
			id: "__standalone__",
			name: "Sessions",
			kind: "standalone",
		});
		expect(result.current.data?.[1].sessions[0]).toMatchObject({
			id: "standalone-1",
			workspaceId: "__standalone__",
			workspaceName: "Sessions",
			title: "Research",
			branch: undefined,
			provisionState: "failed",
			provisionError: "Agent failed to start",
			provisionSteps: [{ id: "agent", status: "running", startedAt: "2026-06-10T16:15:00Z" }],
		});
	});

	// Imported chats that were never opened have no workspace; the session
	// surfaces rely on this flag to skip workspace requests.
	it("keeps needsResume on imported chats in projects and in Scratchpad", async () => {
		respondWith({
			projects: { data: { projects: [{ id: "proj-1", name: "my-app", path: "/p" }] }, error: undefined },
			sessions: {
				data: {
					sessions: [
						{ id: "imported-1", projectId: "proj-1", harness: "codex", status: "idle", isTerminated: false, needsResume: true, updatedAt: "2026-10-18T10:00:00Z" },
						{ id: "standalone-1", harness: "claude-code", status: "idle", isTerminated: false, needsResume: true, updatedAt: "2026-10-18T10:00:00Z" },
					],
				},
				error: undefined,
			},
		});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));

		const sessions = result.current.data?.flatMap((workspace) => workspace.sessions) ?? [];
		expect(sessions.map((session) => [session.id, session.needsResume])).toEqual([
			["imported-1", true],
			["standalone-1", true],
		]);
	});

	it("localizes the standalone workspace name", async () => {
		await appI18n.changeLanguage("zh-CN");
		respondWith({
			sessions: {
				data: {
					sessions: [
						{
							id: "standalone-1",
							harness: "codex",
							status: "working",
							isTerminated: false,
							updatedAt: "2026-06-10T16:15:04Z",
						},
					],
				},
				error: undefined,
			},
		});

		try {
			const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
			await waitFor(() => expect(result.current.isSuccess).toBe(true));

			expect(result.current.data?.[0]).toMatchObject({ name: "会话" });
			expect(result.current.data?.[0].sessions[0]).toMatchObject({ workspaceName: "会话" });
		} finally {
			await appI18n.changeLanguage("en");
		}
	});

	it("maps each session's prs straight from the session list", async () => {
		respondWith({
			projects: { data: { projects: [{ id: "proj-1", name: "my-app", path: "/p" }] }, error: undefined },
			sessions: {
				data: {
					sessions: [
						{
							id: "sess-1",
							projectId: "proj-1",
							status: "pr_open",
							isTerminated: false,
							updatedAt: "2026-06-10T16:15:04Z",
							prs: [
								{
									number: 278,
									state: "open",
									url: "u",
									ci: "passing",
									review: "approved",
									mergeability: "clean",
									reviewComments: false,
									updatedAt: "2026-06-10T16:15:04Z",
								},
							],
						},
						{
							id: "sess-2",
							projectId: "proj-1",
							status: "working",
							isTerminated: false,
							updatedAt: "2026-06-10T16:15:04Z",
						},
					],
				},
				error: undefined,
			},
		});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));

		const sessions = result.current.data?.[0].sessions ?? [];
		expect(sessions[0].prs).toEqual([
			{
				number: 278,
				state: "open",
				url: "u",
				ci: "passing",
				review: "approved",
				mergeability: "clean",
				reviewComments: false,
				updatedAt: "2026-06-10T16:15:04Z",
			},
		]);
		// A session with no PRs maps to an empty stack, so the empty states render.
		expect(sessions[1].prs).toEqual([]);
	});

	it("preserves backend merged status for terminated merged sessions", async () => {
		respondWith({
			projects: { data: { projects: [{ id: "proj-1", name: "my-app", path: "/p" }] }, error: undefined },
			sessions: {
				data: {
					sessions: [
						{
							id: "sess-1",
							projectId: "proj-1",
							status: "merged",
							isTerminated: true,
							updatedAt: "2026-06-10T16:15:04Z",
						},
					],
				},
				error: undefined,
			},
		});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));

		expect(result.current.data?.[0].sessions[0].status).toBe("merged");
		expect(result.current.data?.[0].sessions[0].isTerminated).toBe(true);
	});

	it("falls back to terminated for terminated sessions without a known backend status", async () => {
		respondWith({
			projects: { data: { projects: [{ id: "proj-1", name: "my-app", path: "/p" }] }, error: undefined },
			sessions: {
				data: {
					sessions: [
						{
							id: "sess-1",
							projectId: "proj-1",
							status: "bogus",
							isTerminated: true,
							updatedAt: "2026-06-10T16:15:04Z",
						},
					],
				},
				error: undefined,
			},
		});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));

		expect(result.current.data?.[0].sessions[0].status).toBe("terminated");
		expect(result.current.data?.[0].sessions[0].isTerminated).toBe(true);
	});

	it("surfaces a projects fetch error", async () => {
		const failure = new TypeError("Failed to fetch");
		respondWith({ projects: { data: undefined, error: failure } });

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });

		await waitFor(() => expect(result.current.isError).toBe(true), { timeout: 3_000 });
		expect(result.current.error).toBe(failure);
	});

	it("surfaces a sessions fetch error even when projects load", async () => {
		const failure = new Error("sessions backend down");
		respondWith({
			projects: { data: { projects: [{ id: "proj-1", name: "my-app", path: "/p" }] }, error: undefined },
			sessions: { data: undefined, error: failure },
		});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });

		await waitFor(() => expect(result.current.isError).toBe(true), { timeout: 3_000 });
		expect(result.current.error).toBe(failure);
	});

	it("merges control-plane projects after local ones with kind cloud", async () => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		listProjectsMock.mockResolvedValue({
			items: [
				{
					id: "cp-1",
					orgId: "org-1",
					displayName: "cloud-app",
					repositoryUrl: "https://github.com/acme/cloud-app",
					defaultBranch: "main",
					config: {},
					createdAt: "2026-08-01T00:00:00Z",
					updatedAt: "2026-08-01T00:00:00Z",
				},
			],
			page: { hasMore: false },
		});
		respondWith({
			projects: { data: { projects: [{ id: "proj-1", name: "my-app", path: "/p" }] }, error: undefined },
			sessions: {
				data: {
					sessions: [
						{
							id: "standalone-1",
							displayName: "Research",
							harness: "codex",
							status: "working",
							isTerminated: false,
							updatedAt: "2026-06-10T16:15:04Z",
						},
					],
				},
				error: undefined,
			},
		});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.data).toHaveLength(3));

		expect(result.current.data?.[0]).toMatchObject({ id: "proj-1", name: "my-app", path: "/p" });
		expect(result.current.data?.[1]).toEqual({
			id: "cp-1",
			cloudOrgId: "org-1",
			name: "cloud-app",
			kind: "cloud",
			path: "",
			repo: "https://github.com/acme/cloud-app",
			sessions: [],
		});
		expect(result.current.data?.[2]).toMatchObject({ id: "__standalone__", name: "Sessions" });
		expect(listProjectsMock).toHaveBeenCalledWith("org-1", { limit: 100, standaloneAgents: "exclude" });
		expect(listStandaloneAgentsMock).toHaveBeenCalledWith("org-1", { limit: 100, standaloneAgents: "only" });
	});

	it("scopes the shell to a Cloud standalone agent as one", async () => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		listProjectsMock.mockResolvedValue({ items: [], page: { hasMore: false } });
		listStandaloneAgentsMock.mockResolvedValue({ items: [{
			id: "agent-1", orgId: "org-1", displayName: "Agent", repositoryUrl: "https://scratch.ao.local/agent-1", defaultBranch: "main",
			config: {}, standalone: true, standaloneAgent: true, createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z",
		}], page: { hasMore: false } });
		respondWith({});

		const { result } = renderHook(() => useWorkspaceScope("agent-1"), { wrapper });
		await waitFor(() => expect(result.current.data?.project).toMatchObject({ id: "agent-1", kind: "cloud", standaloneAgent: true }));
	});

	it("lists Cloud standalone agents beside the projects, flagged, and each project once", async () => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		const project = (id: string, extra: Record<string, unknown> = {}) => ({
			id, orgId: "org-1", displayName: id, repositoryUrl: `https://scratch.ao.local/${id}`, defaultBranch: "main",
			config: {}, createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z", ...extra,
		});
		// A control plane without standalone agents lists every project in both.
		listProjectsMock.mockResolvedValue({ items: [project("cp-1")], page: { hasMore: false } });
		listStandaloneAgentsMock.mockResolvedValue({ items: [project("cp-1"), project("agent-1", { standalone: true, standaloneAgent: true })], page: { hasMore: false } });
		listSessionsMock.mockResolvedValue({ items: [{
			id: "s-agent", orgId: "org-1", projectId: "agent-1", kind: "worker", harness: "claude-code", displayName: "Agent", status: "working",
			activityState: "active", isTerminated: false, prs: [], createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z",
		}] });
		respondWith({});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.data?.some((workspace) => workspace.id === "agent-1")).toBe(true));

		expect(result.current.data?.filter((workspace) => workspace.id === "cp-1")).toHaveLength(1);
		expect(result.current.data?.find((workspace) => workspace.id === "cp-1")?.standaloneAgent).toBeUndefined();
		const agent = result.current.data?.find((workspace) => workspace.id === "agent-1");
		expect(agent).toMatchObject({ kind: "cloud", standaloneAgent: true });
		expect(agent?.sessions.map((session) => session.id)).toEqual(["s-agent"]);
	});

	it("maps Cloud failing-check details into the shared PR facts", async () => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		listProjectsMock.mockResolvedValue({
			items: [{ id: "cp-1", displayName: "cloud-app" }],
			page: { hasMore: false },
		});
		listSessionsMock.mockResolvedValue({
			items: [{
				id: "cloud-session-1", projectId: "cp-1", displayName: "Fix CI",
				harness: "codex", kind: "worker", status: "working", isTerminated: false,
				createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z",
				prs: [{
					url: "https://github.com/acme/cloud-app/pull/7", number: 7, state: "open",
					ci: "failing", review: "none", mergeability: "blocked", reviewComments: false,
					failingChecks: [{ name: "unit", status: "failed", conclusion: "failure", url: "https://ci/unit" }],
					updatedAt: "2026-08-01T00:00:00Z",
				}],
			}],
			page: { hasMore: false },
		});
		respondWith({ projects: { data: { projects: [] } }, sessions: { data: { sessions: [] } } });

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.data?.[0]?.sessions).toHaveLength(1));

		expect(result.current.data?.[0]?.sessions[0]?.prs[0]?.failingChecks).toEqual([
			{ name: "unit", status: "failed", conclusion: "failure", url: "https://ci/unit" },
		]);
	});

	it("keeps local projects when the cloud fetch fails", async () => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		listProjectsMock.mockRejectedValue(new Error("control plane down"));
		respondWith({
			projects: { data: { projects: [{ id: "proj-1", name: "my-app", path: "/p" }] }, error: undefined },
		});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		await waitFor(() => expect(listProjectsMock).toHaveBeenCalled());

		expect(result.current.data).toHaveLength(1);
		expect(result.current.data?.[0]).toMatchObject({ id: "proj-1" });
		expect(result.current.isError).toBe(false);
	});

	it("does not call the control plane while cloud is not ready", async () => {
		respondWith({
			projects: { data: { projects: [{ id: "proj-1", name: "my-app", path: "/p" }] }, error: undefined },
		});

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));

		expect(listProjectsMock).not.toHaveBeenCalled();
	});

	it("redraws a component only for the fields it reads, not for every refetch", async () => {
		respondWith({
			projects: { data: { projects: [{ id: "p1", name: "Project", path: "/tmp/project" }] } },
			sessions: { data: { sessions: [{ id: "s1", projectId: "p1", harness: "codex", status: "working", updatedAt: "2026-01-01T00:00:00Z" }] } },
		});
		const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
		const shared = ({ children }: { children: ReactNode }) => (
			<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
		);
		let dataRenders = 0;
		const dataReader = renderHook(() => {
			dataRenders += 1;
			return useWorkspaceQuery().data;
		}, { wrapper: shared });
		const fetchingSeen: boolean[] = [];
		renderHook(() => {
			const fetching = useWorkspaceQuery().isFetching;
			fetchingSeen.push(fetching);
			return fetching;
		}, { wrapper: shared });
		await waitFor(() => expect(dataReader.result.current).toHaveLength(1));
		await waitFor(() => expect(fetchingSeen.at(-1)).toBe(false));
		const settledRenders = dataRenders;

		// Hold the refetch open: observers are notified on a later timer, so a
		// response that settles in microtasks could end before isFetching is drawn.
		let release!: () => void;
		const held = new Promise<void>((resolve) => { release = resolve; });
		const respond = getMock.getMockImplementation()!;
		getMock.mockImplementation(async (url: string, ...rest: unknown[]) => {
			if (url === "/api/v1/sessions") await held;
			return respond(url, ...rest);
		});
		let refetch!: Promise<void>;
		act(() => {
			refetch = queryClient.refetchQueries({ queryKey: workspaceQueryKey });
		});
		// A reader of isFetching still sees the refetch start and end.
		await waitFor(() => expect(fetchingSeen.at(-1)).toBe(true));
		await act(async () => {
			release();
			await refetch;
		});
		await waitFor(() => expect(fetchingSeen.at(-1)).toBe(false));

		expect(getMock.mock.calls.filter(([url]) => url === "/api/v1/sessions")).toHaveLength(2);
		// Same lists back: the data reader is not drawn again.
		expect(dataRenders).toBe(settledRenders);
	});

	it("selects only attention-worthy worker sessions for the always-mounted tray", async () => {
		respondWith({
			projects: { data: { projects: [{ id: "proj-1", name: "my-app", path: "/p" }] }, error: undefined },
			sessions: {
				data: {
					sessions: [
						{ id: "needs-input", projectId: "proj-1", displayName: "Needs input", harness: "codex", status: "needs_input", updatedAt: "2026-08-01T00:00:00Z" },
						{ id: "mergeable", projectId: "proj-1", displayName: "Mergeable", harness: "codex", status: "mergeable", updatedAt: "2026-08-01T00:00:00Z" },
						{ id: "working", projectId: "proj-1", displayName: "Working", harness: "codex", status: "working", updatedAt: "2026-08-01T00:00:00Z" },
						{ id: "merged", projectId: "proj-1", displayName: "Merged", harness: "codex", status: "merged", updatedAt: "2026-08-01T00:00:00Z" },
						{ id: "orchestrator", projectId: "proj-1", displayName: "Orchestrator", harness: "codex", kind: "orchestrator", status: "needs_input", updatedAt: "2026-08-01T00:00:00Z" },
					],
				},
				error: undefined,
			},
		});

		const { result } = renderHook(() => useWorkspaceTraySessions(), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		expect(result.current.data).toEqual([
			{ projectId: "proj-1", projectName: "my-app", sessionId: "needs-input", title: "Needs input", zone: "action" },
			{ projectId: "proj-1", projectName: "my-app", sessionId: "mergeable", title: "Mergeable", zone: "merge" },
		]);
	});
});

describe("useWorkspaceScope board presentation", () => {
	it("reads a hosted session without contacting the laptop or AO Cloud", async () => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		remoteGetMock.mockImplementation(async (path: string) => path.endsWith("/projects")
			? { data: { projects: [{ id: "p", name: "Hosted", path: "/host/repo" }] } }
			: { data: { sessions: [{ id: "s", projectId: "p", kind: "worker", status: "working" }] } });
		const { result } = renderHook(() => useWorkspaceSession("s", "box-a"), { wrapper });
		await waitFor(() => expect(result.current.data?.id).toBe("s"));
		expect(result.current.data?.hostId).toBe("box-a");
		expect(getMock).not.toHaveBeenCalled();
		expect(listProjectsMock).not.toHaveBeenCalled();
		expect(listSessionsMock).not.toHaveBeenCalled();
	});

	it("reads a hosted project from its selected daemon without querying local or cloud", async () => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		remoteGetMock.mockImplementation(async (path: string) => path.endsWith("/projects")
			? { data: { projects: [{ id: "p", name: "Hosted", path: "/host/repo" }] } }
			: { data: { sessions: [{ id: "s", projectId: "p", kind: "worker", status: "working" }] } });
		const { result } = renderHook(() => useWorkspaceScope("p", "s", "box-a"), { wrapper });
		await waitFor(() => expect(result.current.data?.session?.id).toBe("s"));
		expect(result.current.data?.project?.name).toBe("Hosted");
		expect(remoteGetMock).toHaveBeenCalledTimes(2);
		expect(getMock).not.toHaveBeenCalled();
		expect(listProjectsMock).not.toHaveBeenCalled();
		expect(listSessionsMock).not.toHaveBeenCalled();
	});

	it.each([
		{ kind: "orchestrator", isTerminated: false, expected: false },
		{ kind: "orchestrator", isTerminated: true, expected: false },
		{ kind: "worker", isTerminated: false, expected: true },
		{ kind: "worker", isTerminated: true, expected: true },
		{ kind: undefined, isTerminated: false, expected: true },
	])("projects worker presence for $kind, terminated=$isTerminated", async ({ kind, isTerminated, expected }) => {
		respondWith({
			projects: { data: { projects: [{ id: "p", name: "project", path: "/repo" }] } },
			sessions: { data: { sessions: [{ id: "s", projectId: "p", kind, isTerminated, status: "working" }] } },
		});
		const { result } = renderHook(() => useWorkspaceScope("p"), { wrapper });
		await waitFor(() => expect(result.current.isSuccess).toBe(true));
		expect(result.current.data?.hasWorkerSessions).toBe(expected);
		expect(result.current.data?.project).not.toHaveProperty("sessions");
	});

	it("resolves a cloud board after the local query succeeds without a matching project", async () => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		respondWith({});
		listProjectsMock.mockResolvedValue({ items: [{ id: "cloud-1", displayName: "Cloud project" }] });
		listSessionsMock.mockResolvedValue({ items: [{ id: "cloud-worker", projectId: "cloud-1", kind: "worker", status: "working" }] });
		const { result } = renderHook(() => useWorkspaceScope("cloud-1"), { wrapper });
		await waitFor(() => expect(result.current.data?.hasWorkerSessions).toBe(true));
		expect(result.current.data?.project).toMatchObject({ id: "cloud-1", kind: "cloud", name: "Cloud project" });
	});
});

describe("useWorkspaceScope parent orchestrator", () => {
	const identity = { name: "Nova", color: "blue", nameSet: true, setUp: true };
	const daemonLists = {
		projects: [{ id: "home", name: "Home", path: "/home", identity }, { id: "other", name: "Other", path: "/other", identity: { ...identity, name: "Juno" } }],
		sessions: [
			{ id: "nova", projectId: "home", kind: "orchestrator", status: "working" },
			{ id: "juno", projectId: "other", kind: "orchestrator", status: "working" },
			{ id: "worker", projectId: "other", kind: "worker", status: "working", parentSessionId: "nova" },
			{ id: "own", projectId: "other", kind: "worker", status: "working" },
		],
	};
	const cloudProject = { id: "cloud-1", displayName: "Cloud project", identity, orchestratorMode: "v2" };
	const cloudWorker = { id: "cloud-worker", projectId: "cloud-1", kind: "worker", status: "working", parentSessionId: "cloud-home" };
	const cloudHome = { id: "cloud-home", projectId: "cloud-1", kind: "orchestrator", status: "working" };

	it("finds a local worker's parent in another project, and none for a worker without one", async () => {
		respondWith({ projects: { data: { projects: daemonLists.projects } }, sessions: { data: { sessions: daemonLists.sessions } } });
		const { result } = renderHook(() => ({ child: useWorkspaceScope(undefined, "worker").data, own: useWorkspaceScope(undefined, "own").data }), { wrapper });
		await waitFor(() => expect(result.current.child?.parent).toMatchObject({ project: { id: "home", identity: { name: "Nova" } }, orchestrator: { id: "nova" } }));
		expect(result.current.own?.session?.id).toBe("own");
		expect(result.current.own?.parent).toBeUndefined();
	});

	it("keeps the host of a remote worker's parent", async () => {
		remoteGetMock.mockImplementation(async (path: string) => ({ data: path.endsWith("/projects") ? { projects: daemonLists.projects } : { sessions: daemonLists.sessions } }));
		const { result } = renderHook(() => useWorkspaceScope(undefined, "worker", "box-a"), { wrapper });
		await waitFor(() => expect(result.current.data?.parent).toMatchObject({ project: { id: "home", hostId: "box-a" }, orchestrator: { id: "nova" } }));
	});

	it.each([
		{ name: "listed", sessions: [cloudWorker, cloudHome], orchestrator: "cloud-home" },
		{ name: "past the list's newest sessions", sessions: [cloudWorker], orchestrator: undefined },
	])("finds a Cloud worker's parent $name", async ({ sessions, orchestrator }) => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		respondWith({});
		listProjectsMock.mockResolvedValue({ items: [cloudProject] });
		listSessionsMock.mockResolvedValue({ items: sessions });
		const { result } = renderHook(() => useWorkspaceScope(undefined, "cloud-worker"), { wrapper });
		await waitFor(() => expect(result.current.data?.parent?.project).toMatchObject({ id: "cloud-1", identity: { name: "Nova" } }));
		expect(result.current.data?.parent?.orchestrator?.id).toBe(orchestrator);
	});

	it("finds the parent of a Cloud worker the list leaves out, from the view's own read of it", async () => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		respondWith({});
		listProjectsMock.mockResolvedValue({ items: [cloudProject] });
		listSessionsMock.mockResolvedValue({ items: [] });
		const viewed = { id: "cloud-worker", workspaceId: "cloud-1", kind: "worker", parentSessionId: "cloud-home", cloud: { orgId: "org-1" } } as WorkspaceSession;
		const { result } = renderHook(() => useWorkspaceScope("cloud-1", "cloud-worker", undefined, viewed), { wrapper });
		await waitFor(() => expect(result.current.data?.parent?.project).toMatchObject({ id: "cloud-1", identity: { name: "Nova" } }));
	});

	it("finds the parent of the viewed Cloud worker, not of a local one with the same ID", async () => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		respondWith({ projects: { data: { projects: daemonLists.projects } }, sessions: { data: { sessions: daemonLists.sessions } } });
		listProjectsMock.mockResolvedValue({ items: [cloudProject] });
		listSessionsMock.mockResolvedValue({ items: [{ ...cloudWorker, id: "worker" }, cloudHome] });
		const viewed = { id: "worker", workspaceId: "cloud-1", kind: "worker", parentSessionId: "cloud-home", cloud: { orgId: "org-1" } } as WorkspaceSession;
		const { result } = renderHook(() => ({ cloud: useWorkspaceScope(undefined, "worker", undefined, viewed).data, local: useWorkspaceScope(undefined, "worker").data }), { wrapper });
		await waitFor(() => expect(result.current.cloud?.parent?.project.id).toBe("cloud-1"));
		expect(result.current.local?.parent?.project.id).toBe("home");
	});

	it("finds the parent of a worker in a Cloud project shared with this person", async () => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		respondWith({});
		listProjectsMock.mockResolvedValue({ items: [] });
		listSharedProjectsMock.mockResolvedValue({ shared: [{ grant: { id: "g", role: "editor" }, project: { ...cloudProject, orgId: "org-owner" }, sharedByName: "Owner" }] });
		listSharedProjectSessionsMock.mockResolvedValue({ sessions: [cloudWorker, cloudHome, { ...cloudWorker, id: "no-parent", parentSessionId: undefined }] });
		const noParent = renderHook(() => useWorkspaceScope(undefined, "no-parent"), { wrapper });
		await waitFor(() => expect(noParent.result.current.data?.guestProject?.id).toBe("cloud-1"));
		expect(noParent.result.current.data?.parent).toBeUndefined();
		const { rerender, result } = renderHook(() => useWorkspaceScope(undefined, "cloud-worker"), { wrapper });
		await waitFor(() => expect(result.current.data?.parent).toMatchObject({ project: { id: "cloud-1" }, orchestrator: { id: "cloud-home" } }));
		cloudState.ready = false;
		rerender();
		expect(result.current.data?.parent).toBeUndefined();
	});
});

describe("useWorkspacePolling", () => {
	it("polls once per interval however many components subscribe", async () => {
		vi.useFakeTimers();
		try {
			respondWith({});
			const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
			const shared = ({ children }: { children: ReactNode }) => (
				<QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
			);
			renderHook(
				() => {
					useWorkspacePolling();
					useWorkspaceQuery();
					useWorkspaceQuery();
					useWorkspaceTraySessions();
				},
				{ wrapper: shared },
			);
			await vi.advanceTimersByTimeAsync(0);
			const sessionFetches = () => getMock.mock.calls.filter(([url]) => url === "/api/v1/sessions").length;
			const afterMount = sessionFetches();
			await vi.advanceTimersByTimeAsync(15_000);
			expect(sessionFetches()).toBe(afterMount + 1);
			await vi.advanceTimersByTimeAsync(15_000);
			expect(sessionFetches()).toBe(afterMount + 2);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("cloud projects made elsewhere", () => {
	const cloudProject = (id: string, displayName: string) => ({
		id, orgId: "org-1", displayName, repositoryUrl: `https://github.com/acme/${displayName}`, defaultBranch: "main",
		config: {}, createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z",
	});
	const cloudSession = (id: string, projectId: string) => ({
		id, orgId: "org-1", projectId, kind: "worker", harness: "claude-code", displayName: id, status: "working",
		activityState: "active", isTerminated: false, prs: [], createdAt: "2026-08-01T00:00:00Z", updatedAt: "2026-08-01T00:00:00Z",
	});

	function clientWrapper() {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } });
		const Wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
		return { queryClient, Wrapper };
	}

	beforeEach(() => {
		cloudState.ready = true;
		cloudState.org = { id: "org-1" };
		respondWith({});
	});

	it("refetches the project list once when the session list has a session of an unknown project", async () => {
		// The project was made through the API after the list was fetched: the
		// list is refetched so the project and its session show up.
		listProjectsMock
			.mockResolvedValueOnce({ items: [cloudProject("cp-1", "known")], page: { hasMore: false } })
			.mockResolvedValue({ items: [cloudProject("cp-1", "known"), cloudProject("cp-new", "made-elsewhere")], page: { hasMore: false } });
		listSessionsMock.mockResolvedValue({ items: [cloudSession("s-new", "cp-new")], page: { hasMore: false } });
		const { queryClient, Wrapper } = clientWrapper();

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper: Wrapper });

		await waitFor(() => expect(result.current.data?.find((workspace) => workspace.id === "cp-new")?.sessions.map((session) => session.id)).toEqual(["s-new"]), { timeout: 3000 });
		expect(listProjectsMock).toHaveBeenCalledTimes(2);

		// Seen again (the next poll), it is not asked for again.
		await queryClient.refetchQueries({ queryKey: cloudSessionsQueryKey });
		await new Promise((resolve) => setTimeout(resolve, UNKNOWN_CLOUD_PROJECT_REFETCH_DEBOUNCE_MS + 100));
		expect(listProjectsMock).toHaveBeenCalledTimes(2);
	});

	it("keeps a project opened by link listed after the list, which reads only its first page, is read again", async () => {
		forgetLinkedCloudProjects();
		listProjectsMock.mockResolvedValue({ items: [cloudProject("cp-1", "known")], page: { hasMore: true } });
		const { queryClient, Wrapper } = clientWrapper();
		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper: Wrapper });
		await waitFor(() => expect(result.current.data?.some((workspace) => workspace.id === "cp-1")).toBe(true));

		// Another account's link never reaches this one's list.
		retainLinkedCloudProject(queryClient, "https://cp.example.com", "other-user", "org-1", cloudProject("cp-theirs", "theirs"));
		retainLinkedCloudProject(queryClient, "https://cp.example.com", "guest-user", "org-1", cloudProject("cp-far", "page-two"));
		await waitFor(() => expect(result.current.data?.some((workspace) => workspace.id === "cp-far")).toBe(true));
		// Read again with the list, so what was saved since (its settings) shows.
		getProjectMock.mockResolvedValue({ project: { ...cloudProject("cp-far", "page-two"), config: { defaultHarness: "codex" } } });
		await queryClient.refetchQueries({ queryKey: cloudProjectsQueryKey });
		const key = [...cloudProjectsQueryKey, "https://cp.example.com", "org-1"];
		const listed = queryClient.getQueryData<Array<{ id: string; config: unknown }>>(key);
		expect(listed?.map((project) => project.id)).toEqual(["cp-1", "cp-far"]);
		expect(listed?.[1]?.config).toEqual({ defaultHarness: "codex" });
		expect(getProjectMock).toHaveBeenCalledWith("org-1", "cp-far");
		expect(getProjectMock).not.toHaveBeenCalledWith("org-1", "cp-theirs");

		// One that can't be read for a moment stays as it was; one gone leaves the list.
		getProjectMock.mockRejectedValueOnce(new CloudCpError("unavailable", { status: 503 }));
		await queryClient.refetchQueries({ queryKey: cloudProjectsQueryKey });
		expect(queryClient.getQueryData<Array<{ id: string }>>(key)?.map((project) => project.id)).toEqual(["cp-1", "cp-far"]);
		getProjectMock.mockRejectedValue(new CloudCpError("not found", { status: 404 }));
		await queryClient.refetchQueries({ queryKey: cloudProjectsQueryKey });
		expect(queryClient.getQueryData<Array<{ id: string }>>(key)?.map((project) => project.id)).toEqual(["cp-1"]);
		forgetLinkedCloudProjects();
	});

	it("keeps a project opened by link while the list re-reads another, and keeps each read for later", async () => {
		forgetLinkedCloudProjects();
		listProjectsMock.mockResolvedValue({ items: [cloudProject("cp-1", "known")], page: { hasMore: true } });
		const { queryClient, Wrapper } = clientWrapper();
		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper: Wrapper });
		await waitFor(() => expect(result.current.data?.some((workspace) => workspace.id === "cp-1")).toBe(true));
		const key = [...cloudProjectsQueryKey, "https://cp.example.com", "org-1"];
		const ids = () => queryClient.getQueryData<Array<{ id: string }>>(key)?.map((project) => project.id);

		retainLinkedCloudProject(queryClient, "https://cp.example.com", "guest-user", "org-1", cloudProject("cp-far", "page-two"));
		let answer: (value: unknown) => void = () => undefined;
		getProjectMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
		const refresh = queryClient.refetchQueries({ queryKey: cloudProjectsQueryKey });
		await waitFor(() => expect(getProjectMock).toHaveBeenCalledWith("org-1", "cp-far"));
		retainLinkedCloudProject(queryClient, "https://cp.example.com", "guest-user", "org-1", cloudProject("cp-next", "opened-meanwhile"));
		answer({ project: { ...cloudProject("cp-far", "page-two"), config: { defaultHarness: "codex" } } });
		await refresh;
		expect(ids()).toEqual(["cp-1", "cp-far", "cp-next"]);

		// The fresh read is what a later read that can't reach the project falls back on.
		getProjectMock.mockRejectedValue(new CloudCpError("unavailable", { status: 503 }));
		await queryClient.refetchQueries({ queryKey: cloudProjectsQueryKey });
		const far = queryClient.getQueryData<Array<{ id: string; config?: unknown }>>(key)?.find((project) => project.id === "cp-far");
		expect(far?.config).toEqual({ defaultHarness: "codex" });
		forgetLinkedCloudProjects();
	});

	it("isolates a linked session from a previous user's late create in the same organization", async () => {
		const { queryClient, Wrapper } = clientWrapper();
		listProjectsMock.mockResolvedValue({ items: [cloudProject("cp-1", "known")], page: { hasMore: false } });
		const worker = { ...cloudSession("s-new", "cp-1"), sandboxProvider: "boat" } as unknown as CloudCpSession;
		getSessionMock.mockResolvedValueOnce({ session: worker }).mockImplementationOnce(() => new Promise(() => {}));
		const { result, rerender } = renderHook(() => useCloudSessionQuery("org-1", "s-new", true, false, true), { wrapper: Wrapper });
		await waitFor(() => expect(result.current.data?.id).toBe("s-new"));
		cloudState.userId = "another-user";
		rerender();
		seedCreatedFreestyleSession(queryClient, "https://cp.example.com", "org-1", worker);
		expect(queryClient.getQueryData(["cloud-session", "https://cp.example.com", "org-1", "s-new"])).toBeDefined();
		expect(result.current.data).toBeUndefined();
		expect(result.current.isPending).toBe(true);
	});

	it("refetches the project list when a session lookup finds a session of an unknown project", async () => {
		// A session opened straight from a link or right after the API made it.
		listProjectsMock.mockResolvedValue({ items: [cloudProject("cp-1", "known")], page: { hasMore: false } });
		getSessionMock.mockResolvedValue({ session: cloudSession("s-new", "cp-new") });
		const { Wrapper } = clientWrapper();

		const { result } = renderHook(() => ({ board: useWorkspaceQuery(), lookup: useCloudSessionQuery("org-1", "s-new") }), { wrapper: Wrapper });
		await waitFor(() => expect(result.current.board.data?.some((workspace) => workspace.id === "cp-1")).toBe(true));
		await waitFor(() => expect(result.current.lookup.data?.projectId).toBe("cp-new"));
		await waitFor(() => expect(listProjectsMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
	});

	describe("polling a session lookup", () => {
		// The view polls the direct lookup while the list does not have the
		// session. It stops once the session is gone (404), the lookup fails, or
		// the session is terminated.
		async function pollFor(milliseconds: number) {
			await act(async () => {
				await vi.advanceTimersByTimeAsync(milliseconds);
			});
		}

		beforeEach(() => {
			vi.useFakeTimers();
			getSessionMock.mockReset();
			listProjectsMock.mockResolvedValue({ items: [], page: { hasMore: false } });
		});

		afterEach(() => {
			vi.useRealTimers();
		});

		it("keeps polling a live session", async () => {
			getSessionMock.mockResolvedValue({ session: cloudSession("s-1", "cp-1") });
			const { Wrapper } = clientWrapper();
			const { unmount } = renderHook(() => useCloudSessionQuery("org-1", "s-1", true, true), { wrapper: Wrapper });
			await pollFor(0);
			expect(getSessionMock).toHaveBeenCalledTimes(1);
			await pollFor(10_000);
			expect(getSessionMock).toHaveBeenCalledTimes(3);
			unmount();
		});

		it("stops for a session the control plane no longer has, without a retry", async () => {
			getSessionMock.mockRejectedValue(new CloudCpError("session not found", { status: 404, code: "not_found" }));
			const { Wrapper } = clientWrapper();
			const { result, unmount } = renderHook(() => useCloudSessionQuery("org-1", "s-gone", true, true), { wrapper: Wrapper });
			await pollFor(0);
			expect(result.current.isError).toBe(true);
			await pollFor(30_000);
			expect(getSessionMock).toHaveBeenCalledTimes(1);
			unmount();
		});

		it("stops once the lookup fails", async () => {
			getSessionMock
				.mockResolvedValueOnce({ session: cloudSession("s-1", "cp-1") })
				.mockRejectedValue(new CloudCpError("unavailable", { status: 503 }));
			const { Wrapper } = clientWrapper();
			const { result, unmount } = renderHook(() => useCloudSessionQuery("org-1", "s-1", true, true), { wrapper: Wrapper });
			await pollFor(0);
			expect(result.current.isError).toBe(false);
			// The next poll fails, and its one retry too.
			await pollFor(5_100);
			expect(result.current.isError).toBe(true);
			const calls = getSessionMock.mock.calls.length;
			expect(calls).toBe(3);
			await pollFor(30_000);
			expect(getSessionMock).toHaveBeenCalledTimes(calls);
			unmount();
		});

		it("stops for a terminated session", async () => {
			getSessionMock.mockResolvedValue({ session: { ...cloudSession("s-1", "cp-1"), isTerminated: true } });
			const { Wrapper } = clientWrapper();
			const { unmount } = renderHook(() => useCloudSessionQuery("org-1", "s-1", true, true), { wrapper: Wrapper });
			await pollFor(0);
			await pollFor(30_000);
			expect(getSessionMock).toHaveBeenCalledTimes(1);
			unmount();
		});
	});

	it("asks once for a project the list never returns, however often its session is seen", async () => {
		listProjectsMock.mockResolvedValue({ items: [cloudProject("cp-1", "known")], page: { hasMore: false } });
		listSessionsMock.mockResolvedValue({ items: [cloudSession("s-far", "cp-past-first-page")], page: { hasMore: false } });
		const { queryClient, Wrapper } = clientWrapper();

		renderHook(() => useWorkspaceQuery(), { wrapper: Wrapper });

		await waitFor(() => expect(listProjectsMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
		for (let poll = 0; poll < 3; poll++) await queryClient.refetchQueries({ queryKey: cloudSessionsQueryKey });
		await new Promise((resolve) => setTimeout(resolve, UNKNOWN_CLOUD_PROJECT_REFETCH_DEBOUNCE_MS + 100));
		expect(listProjectsMock).toHaveBeenCalledTimes(2);
	});

	it("gathers sightings into one refetch, and leaves a list not fetched yet alone", () => {
		vi.useFakeTimers();
		try {
			const queryClient = new QueryClient();
			const invalidate = vi.spyOn(queryClient, "invalidateQueries").mockResolvedValue();
			const key = [...cloudProjectsQueryKey, "https://cp.example.com", "org-1"];

			expect(refetchCloudProjectsForUnknownSessions(queryClient, "https://cp.example.com", "org-1", [{ projectId: "cp-a" }])).toBe(false);

			queryClient.setQueryData(key, [cloudProject("cp-1", "known")]);
			expect(refetchCloudProjectsForUnknownSessions(queryClient, "https://cp.example.com", "org-1", [{ projectId: "cp-1" }])).toBe(false);
			// A session lookup and an event see two new projects in the same moment.
			expect(refetchCloudProjectsForUnknownSessions(queryClient, "https://cp.example.com", "org-1", [{ projectId: "cp-a" }])).toBe(true);
			expect(refetchCloudProjectsForUnknownSessions(queryClient, "https://cp.example.com", "org-1", [{ projectId: "cp-b" }])).toBe(true);
			expect(refetchCloudProjectsForUnknownSessions(queryClient, "https://cp.example.com", "org-1", [{ projectId: "cp-a" }])).toBe(false);
			expect(invalidate).not.toHaveBeenCalled();
			vi.advanceTimersByTime(UNKNOWN_CLOUD_PROJECT_REFETCH_DEBOUNCE_MS);
			expect(invalidate).toHaveBeenCalledTimes(1);
			expect(invalidate).toHaveBeenCalledWith({ queryKey: key, exact: true });
		} finally {
			vi.useRealTimers();
		}
	});

	it("refetches the project list when the window regains focus", async () => {
		listProjectsMock.mockResolvedValue({ items: [cloudProject("cp-1", "known")], page: { hasMore: false } });
		const { Wrapper } = clientWrapper();

		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper: Wrapper });
		await waitFor(() => expect(result.current.data?.some((workspace) => workspace.id === "cp-1")).toBe(true));
		expect(listProjectsMock).toHaveBeenCalledTimes(1);

		act(() => {
			focusManager.setFocused(false);
			focusManager.setFocused(true);
		});
		await waitFor(() => expect(listProjectsMock).toHaveBeenCalledTimes(2));
		focusManager.setFocused(undefined);
	});
});

describe("refreshCloudSessionLifecycle", () => {
	it("refreshes the sessions shared from other organizations with the cloud sessions", async () => {
		const queryClient = new QueryClient();
		const invalidate = vi.spyOn(queryClient, "invalidateQueries");
		await refreshCloudSessionLifecycle(queryClient);
		expect(invalidate).toHaveBeenCalledWith({ queryKey: cloudSessionsQueryKey });
		expect(invalidate).toHaveBeenCalledWith({ queryKey: ["cloud-session"] });
		// A shared session reads as connected from its own list, polled every 15 s.
		expect(invalidate).toHaveBeenCalledWith({ queryKey: sharedCloudWorkspacesQueryKey });
	});
});

describe("seedCreatedFreestyleSession", () => {
	const created = (sandboxProvider: string) => ({ id: "s-new", projectId: "p1", sandboxProvider }) as unknown as CloudCpSession;
	const listKey = [...cloudSessionsQueryKey, "https://cp", "org-1"];
	const lookupKey = ["cloud-session", "https://cp", "org-1", "s-new"];

	it.each(["freestyle", "boat"])("seeds a %s session's lookup but never an unloaded list", (provider) => {
		const queryClient = new QueryClient();
		seedCreatedFreestyleSession(queryClient, "https://cp", "org-1", created(provider));
		expect(queryClient.getQueryData(listKey)).toBeUndefined();
		expect(queryClient.getQueryData(lookupKey)).toMatchObject({ id: "s-new" });
	});

	it("adds the session to a loaded list once and keeps a lookup already read", () => {
		const queryClient = new QueryClient();
		const other = { id: "s-old", projectId: "p1" } as unknown as CloudCpSession;
		const read = { ...created("boat"), displayName: "read" } as CloudCpSession;
		queryClient.setQueryData(listKey, [other]);
		queryClient.setQueryData(lookupKey, read);
		seedCreatedFreestyleSession(queryClient, "https://cp", "org-1", created("boat"));
		seedCreatedFreestyleSession(queryClient, "https://cp", "org-1", created("boat"));
		expect((queryClient.getQueryData(listKey) as CloudCpSession[]).map((s) => s.id)).toEqual(["s-old", "s-new"]);
		expect(queryClient.getQueryData(lookupKey)).toBe(read);
	});

	it("leaves a Coder session to the list's next read", () => {
		const queryClient = new QueryClient();
		seedCreatedFreestyleSession(queryClient, "https://cp", "org-1", created("coder"));
		expect(queryClient.getQueryData(lookupKey)).toBeUndefined();
	});
});

describe("toCloudWorkspace", () => {
	const project = (config: Record<string, unknown>) => ({
		id: "p-1", orgId: "org-1", displayName: "Platform", repositoryUrl: "https://github.com/acme/api", defaultBranch: "main",
		config, createdAt: "", updatedAt: "",
	});

	it("marks a workspace and lists every repository as its own", () => {
		const workspace = toCloudWorkspace(project({ layout: "workspace", repos: [{ url: "https://github.com/acme/web" }] }) as never, [], "org-1");
		expect(workspace).toMatchObject({ kind: "cloud", cloudLayout: "workspace" });
		expect(workspace.workspaceRepos).toEqual([
			{ name: "api", relativePath: "api", repo: "https://github.com/acme/api" },
			{ name: "web", relativePath: "web", repo: "https://github.com/acme/web" },
		]);
	});

	it("leaves a project with additional repositories unmarked", () => {
		const workspace = toCloudWorkspace(project({ repos: [{ url: "https://github.com/acme/web" }] }) as never, [], "org-1");
		expect(workspace.cloudLayout).toBeUndefined();
		expect(workspace.workspaceRepos).toBeUndefined();
	});

	it("keeps the main repository for the project's avatar, except on a standalone agent", () => {
		expect(toCloudWorkspace(project({}) as never, [], "org-1").repo).toBe("https://github.com/acme/api");
		expect(toCloudWorkspace({ ...project({}), repositoryUrl: "", standaloneAgent: true } as never, [], "org-1").repo).toBeUndefined();
	});
});
