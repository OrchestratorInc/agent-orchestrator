import { act, renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const { localGet, remoteConnect, remotePreviewUrls } = vi.hoisted(() => ({ localGet: vi.fn(), remoteConnect: vi.fn(), remotePreviewUrls: vi.fn() }));
vi.mock("../lib/api-client", () => ({ apiClient: { GET: localGet }, hasTrustedApiBaseUrl: () => true, reportingFetch: (input: Request) => fetch(input) }));
vi.mock("../lib/bridge", () => ({ aoBridge: { remotes: { connect: remoteConnect, previewUrls: remotePreviewUrls, disconnect: vi.fn() } } }));
vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));
vi.mock("./useCloudCp", () => ({ useCloudCp: () => ({ ready: false, baseUrl: "", client: {} }) }));
vi.mock("./useCloudOrg", () => ({ useCloudOrg: () => ({ org: undefined, ready: false }) }));

import { connectHost, connectedHosts, disconnectHost } from "../lib/host-clients";
import { useUiStore } from "../stores/ui-store";
import { appI18n } from "../i18n";
import { sessionUiKey } from "../lib/hosts";
import { useRemoteUnpinStore } from "../stores/remote-unpin-store";
import { clearOptimisticSessionKill, trackOptimisticSessionKill } from "./optimistic-session-kills";
import { clearOptimisticProjectRemoval, trackOptimisticProjectRemoval } from "./optimistic-project-removals";
import { remoteWorkspaceQueryKey, useRemoteWorkspaces, useWorkspaceQuery, useWorkspaceSession } from "./useWorkspaceQuery";

function wrapper({ children }: { children: ReactNode }) {
	return <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>;
}

beforeEach(() => useUiStore.setState({ developerMode: true, remoteHosts: true }));

afterEach(async () => {
	useUiStore.setState({ developerMode: false, remoteHosts: false });
	for (const hostId of connectedHosts()) await disconnectHost(hostId);
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function prepareTwoHosts() {
	localGet.mockImplementation(async (path: string) => path === "/api/v1/projects"
		? { data: { projects: [{ id: "project-1", name: "Local", path: "/local" }] } }
		: { data: { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [] }] } });
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const url = input instanceof Request ? input.url : String(input);
		return new Response(JSON.stringify(url.endsWith("/projects")
			? { projects: [{ id: "project-1", name: "Remote", path: "/remote", autoSpawnPauses: [{ harness: "claude-code", model: "sonnet", effort: "high", kind: "worker", errorCode: "UNSUPPORTED_MODEL", failures: 3, message: "Unavailable", pausedAt: "now" }] }]  }
			: { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [] }] }),
		{ status: 200, headers: { "content-type": "application/json" } });
	}));
	await connectHost("http://box-a:3001");
}

it("lists remote projects separately so local actions cannot target a same-named remote session", async () => {
	await prepareTwoHosts();
	const { result } = renderHook(() => ({ local: useWorkspaceQuery(), remote: useRemoteWorkspaces() }), { wrapper });
	await waitFor(() => expect(result.current.remote.data).toHaveLength(1));
	expect(result.current.local.data?.map((project) => project.name)).toEqual(["Local"]);
	expect(result.current.remote.data?.map((project) => [project.name, project.sessions[0]?.hostId])).toEqual([["Remote", "box-a"]]);
	expect(result.current.remote.data?.[0].autoSpawnPauses?.[0]).toMatchObject({ model: "sonnet", effort: "high", kind: "worker" });
});

it("reports a failed remote query instead of treating the host as empty and healthy", async () => {
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async () => new Response('{"error":"unavailable"}', {
		status: 500,
		headers: { "content-type": "application/json" },
	})));
	await connectHost("http://box-a:3001");
	const { result } = renderHook(() => useRemoteWorkspaces(), { wrapper });
	await waitFor(() => expect(result.current.failedHostIds).toEqual(["box-a"]), { timeout: 3000 });
	expect(result.current.data).toEqual([]);
	expect(result.current.loadedProjectHostIds).toEqual([]);
});

it.each([
	[401, true],
	[426, true],
	[502, true],
	[504, true],
	[530, true],
	[500, false],
])("rechecks a connected host after a remote HTTP %i response only when connection health is in doubt", async (status, shouldRecheck) => {
	const hostId = `box-${status}`;
	remoteConnect.mockResolvedValue({ hostId, label: "Box", url: "http://box:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "failed" }, { status })));
	await connectHost("http://box:3001");
	const dispatched = vi.spyOn(window, "dispatchEvent");
	const { result } = renderHook(() => useWorkspaceSession("session-1", hostId), { wrapper });
	await waitFor(() => expect(result.current.isError).toBe(true));
	expect(dispatched.mock.calls.some(([event]) => event.type === "ao:remote-host-check" && (event as CustomEvent<string>).detail === hostId)).toBe(shouldRecheck);
});

it("rechecks a connected host when a remote read gets no answer", async () => {
	remoteConnect.mockResolvedValue({ hostId: "box-silent", label: "Box", url: "http://box:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async () => { throw new TypeError("fetch failed"); }));
	await connectHost("http://box:3001");
	const dispatched = vi.spyOn(window, "dispatchEvent");
	const { result } = renderHook(() => useRemoteWorkspaces(), { wrapper });
	await waitFor(() => expect(result.current.failedHostIds).toEqual(["box-silent"]), { timeout: 3000 });
	expect(dispatched.mock.calls.some(([event]) => event.type === "ao:remote-host-check" && (event as CustomEvent<string>).detail === "box-silent")).toBe(true);
});

it("coalesces simultaneous and repeated remote request failures into one host recheck", async () => {
	remoteConnect.mockResolvedValue({ hostId: "box-gate", label: "Box", url: "http://box:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async () => Response.json({ error: "unauthorized", code: "BAD_PASSWORD" }, { status: 401 })));
	await connectHost("http://box:3001");
	const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
	const dispatched = vi.spyOn(window, "dispatchEvent");
	const { result } = renderHook(() => useRemoteWorkspaces(), { wrapper });
	await waitFor(() => expect(result.current.failedHostIds).toEqual(["box-gate"]), { timeout: 3000 });
	const checkCount = () => dispatched.mock.calls.filter(([event]) => event.type === "ao:remote-host-check").length;
	expect(checkCount()).toBe(1);
	await act(async () => { await result.current.refetch(); });
	expect(checkCount()).toBe(1);
	now.mockReturnValue(1_002_000);
	await act(async () => { await result.current.refetch(); });
	expect(checkCount()).toBe(2);
});

it("keeps a host's registered projects visible when its sessions request fails", async () => {
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	let sessionsFail = true;
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const url = input instanceof Request ? input.url : String(input);
		const isProjects = url.endsWith("/projects");
		return new Response(JSON.stringify(isProjects
			? { projects: [{ id: "project-1", name: "Remote", path: "/remote" }] }
			: sessionsFail ? { error: "unavailable" } : { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [] }] }), {
			status: !isProjects && sessionsFail ? 500 : 200,
			headers: { "content-type": "application/json" },
		});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(() => useRemoteWorkspaces(), {
		wrapper: ({ children }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
	});

	await waitFor(() => expect(result.current.failedHostIds).toEqual(["box-a"]), { timeout: 3000 });
	expect(result.current.loadedProjectHostIds).toEqual(["box-a"]);
	expect(result.current.data).toEqual([expect.objectContaining({
		hostId: "box-a", id: "project-1", name: "Remote", sessions: [],
	})]);

	sessionsFail = false;
	await act(async () => { await queryClient.invalidateQueries({ queryKey: remoteWorkspaceQueryKey("box-a") }); });
	await waitFor(() => expect(result.current.failedHostIds).toEqual([]));
	expect(result.current.data[0]?.sessions).toEqual([expect.objectContaining({ id: "session-1", hostId: "box-a" })]);

	sessionsFail = true;
	await act(async () => { await queryClient.invalidateQueries({ queryKey: remoteWorkspaceQueryKey("box-a") }); });
	await waitFor(() => expect(result.current.failedHostIds).toEqual(["box-a"]), { timeout: 3000 });
	expect(result.current.data[0]).toEqual(expect.objectContaining({ hostId: "box-a", id: "project-1" }));
});

it("maps remote artifact raw reads through the host proxy", async () => {
	await prepareTwoHosts();
	remotePreviewUrls.mockReset();
	const rawUrl = "http://ao-preview-artifact.onuxg43jn5xc2mi.localhost:3001/docs/report.md?raw=true";
	const mapped = "http://ao-preview-token.localhost:4000/docs/report.md?raw=true";
	remotePreviewUrls.mockResolvedValue([mapped]);
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const url = input instanceof Request ? input.url : String(input);
		return Response.json(url.endsWith("/projects")
			? { projects: [{ id: "project-1", name: "Remote", path: "/remote" }] }
			: { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [], artifactFiles: [{ path: "docs/report.md", name: "report.md", kind: "markdown", size: 12, rawUrl }] }] });
	}));
	const { result } = renderHook(() => useRemoteWorkspaces(), { wrapper });
	await waitFor(() => expect(result.current.data[0]?.sessions[0]?.artifactFiles?.[0]?.rawUrl).toBe(mapped));
	// One call for every artifact of the list, not one per artifact.
	expect(remotePreviewUrls).toHaveBeenCalledTimes(1);
	expect(remotePreviewUrls).toHaveBeenCalledWith("box-a", [{ sessionId: "session-1", sourceUrl: rawUrl }]);
});

it("maps every artifact of every remote session in one call, in list order", async () => {
	await prepareTwoHosts();
	remotePreviewUrls.mockReset();
	const raw = (name: string) => `http://ao-preview-artifact.x.localhost:3001/${name}?raw=true`;
	remotePreviewUrls.mockImplementation(async (_hostId: string, requests: Array<{ sessionId: string; sourceUrl: string }>) => requests.map(({ sessionId, sourceUrl }) => `proxied:${sessionId}:${sourceUrl}`));
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const url = input instanceof Request ? input.url : String(input);
		return Response.json(url.endsWith("/projects")
			? { projects: [{ id: "project-1", name: "Remote", path: "/remote" }] }
			: { sessions: [
				{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [], artifactFiles: [{ path: "a.md", name: "a.md", kind: "markdown", size: 1, rawUrl: raw("a.md") }, { path: "b.md", name: "b.md", kind: "markdown", size: 1 }] },
				{ id: "session-2", projectId: "project-1", harness: "codex", status: "working", prs: [], artifactFiles: [{ path: "c.md", name: "c.md", kind: "markdown", size: 1, rawUrl: raw("c.md") }] },
			] });
	}));
	const { result } = renderHook(() => useRemoteWorkspaces(), { wrapper });
	await waitFor(() => expect(result.current.data[0]?.sessions).toHaveLength(2));
	const [first, second] = result.current.data[0]!.sessions;
	expect(first.artifactFiles?.map((file) => file.rawUrl)).toEqual([`proxied:session-1:${raw("a.md")}`, undefined]);
	expect(second.artifactFiles?.map((file) => file.rawUrl)).toEqual([`proxied:session-2:${raw("c.md")}`]);
	expect(remotePreviewUrls).toHaveBeenCalledTimes(1);
});

// A host's list is polled every 15 s and is mostly unchanged; the host then
// answers 304 and the list read before is used again.
it("reuses a remote host's last session list when the host answers 304", async () => {
	await prepareTwoHosts();
	const sessionRequests: Request[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(String(input));
		if (request.url.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		sessionRequests.push(request);
		if (request.headers.get("If-None-Match") === `"list-1"`) return new Response(null, { status: 304, headers: { ETag: `"list-1"` } });
		return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [] }] }, { headers: { ETag: `"list-1"` } });
	}));
	const { result } = renderHook(() => useRemoteWorkspaces(), { wrapper });
	await waitFor(() => expect(result.current.data[0]?.sessions[0]?.id).toBe("session-1"));
	const before = sessionRequests.length;
	await act(async () => { await result.current.refetch(); });
	expect(sessionRequests.length).toBeGreaterThan(before);
	expect(sessionRequests.at(-1)!.headers.get("If-None-Match")).toBe(`"list-1"`);
	expect(result.current.data[0]?.sessions[0]?.id).toBe("session-1");
	expect(result.current.failedHostIds).toEqual([]);
});

it("never keeps a remote daemon's inline artifact origin, which here would name this computer", async () => {
	await prepareTwoHosts();
	remotePreviewUrls.mockResolvedValue(["http://ao-preview-token.localhost:4000/q3/report.html?raw=true"]);
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const url = input instanceof Request ? input.url : String(input);
		return Response.json(url.endsWith("/projects")
			? { projects: [{ id: "project-1", name: "Remote", path: "/remote" }] }
			: { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [], artifactFiles: [{ path: "q3/report.html", name: "report.html", kind: "html", size: 12, rawUrl: "http://ao-preview-artifact.x.localhost:3001/q3/report.html?raw=true", inlineUrl: "http://ao-inline-artifact.x.localhost:3001/q3/report.html" }] }] });
	}));
	const { result } = renderHook(() => useRemoteWorkspaces(), { wrapper });
	await waitFor(() => expect(result.current.data[0]?.sessions[0]?.artifactFiles?.[0]?.path).toBe("q3/report.html"));
	expect(result.current.data[0]?.sessions[0]?.artifactFiles?.[0]?.inlineUrl).toBeUndefined();
});

it("shows a saved host's last lists without reading it, and its session while it is offline", async () => {
	const fetchMock = vi.fn(async () => new Response("{}", { status: 200 }));
	vi.stubGlobal("fetch", fetchMock);
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(["remote-workspaces", "box-a", "projects"], [{ id: "project-1", name: "Remote", path: "/remote" }]);
	queryClient.setQueryData(["remote-workspaces", "box-a", "sessions"], [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [] }]);
	const cachedHostIds = ["box-a"];
	const { result } = renderHook(() => ({
		saved: useRemoteWorkspaces({ cachedHostIds }),
		connectedOnly: useRemoteWorkspaces(),
		session: useWorkspaceSession("session-1", "box-a", false),
	}), { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider> });
	expect(result.current.saved.data.map((project) => [project.name, project.hostId])).toEqual([["Remote", "box-a"]]);
	expect(result.current.saved.failedHostIds).toEqual([]);
	expect(result.current.saved.loadedProjectHostIds).toEqual([]);
	// The new-task pickers list only hosts that can take work.
	expect(result.current.connectedOnly.data).toEqual([]);
	expect(result.current.session.data?.id).toBe("session-1");
	expect(fetchMock).not.toHaveBeenCalled();
});

it("keeps the same lists across re-renders until a host's data changes", async () => {
	await prepareTwoHosts();
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result, rerender } = renderHook(() => useRemoteWorkspaces(), {
		wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await waitFor(() => {
		expect(result.current.data).toHaveLength(1);
		expect(result.current.loadedSessionHostIds).toEqual(["box-a"]);
	});
	const { data, failedHostIds, loadedProjectHostIds, loadedSessionHostIds } = result.current;
	rerender();
	// The shell passes these to the memoized sidebar; new lists on every render would re-render it.
	expect(result.current.data).toBe(data);
	expect(result.current.failedHostIds).toBe(failedHostIds);
	expect(result.current.loadedProjectHostIds).toBe(loadedProjectHostIds);
	expect(result.current.loadedSessionHostIds).toBe(loadedSessionHostIds);
	act(() => client.setQueryData(["remote-workspaces", "box-a", "projects"], [{ id: "project-1", name: "Renamed", path: "/remote" }]));
	await waitFor(() => expect(result.current.data[0]?.name).toBe("Renamed"));
});

it("labels remote sessions with their program title without Developer Mode", async () => {
	useUiStore.setState({ developerMode: false });
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const url = input instanceof Request ? input.url : String(input);
		return Response.json(url.endsWith("/projects")
			? { projects: [{ id: "project-1", name: "Remote", path: "/remote" }] }
			: { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [], displayName: "Fix login", terminalTitle: "vim main.go" }] });
	}));
	await connectHost("http://box-a:3001");
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const { result } = renderHook(() => useRemoteWorkspaces(), {
		wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	await waitFor(() => expect(result.current.data[0]?.sessions[0]?.title).toBe("vim main.go"));
});

// A saved host whose lists are only in the cache: nothing below refetches, so
// each change has to reach the memoized lists without new host data.
function renderCachedHost(sessions: unknown[], projects: unknown[] = [{ id: "project-1", name: "Remote", path: "/remote" }]) {
	vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	client.setQueryData(["remote-workspaces", "box-a", "projects"], projects);
	client.setQueryData(["remote-workspaces", "box-a", "sessions"], sessions);
	const cachedHostIds = ["box-a"];
	const view = renderHook(() => useRemoteWorkspaces({ cachedHostIds }), {
		wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
	});
	return { client, ...view };
}

it("applies and lifts an unpin made here while the host's lists stay the same", () => {
	const pinnedAt = "2026-11-01T00:00:00Z";
	const { client, result } = renderCachedHost([{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [], isPinned: true, pinnedAt }]);
	const sessionsData = client.getQueryData(["remote-workspaces", "box-a", "sessions"]);
	expect(result.current.data[0]?.sessions[0]?.isPinned).toBe(true);
	try {
		act(() => useRemoteUnpinStore.getState().add("box-a", "session-1", pinnedAt));
		expect(result.current.data[0]?.sessions[0]?.isPinned).toBe(false);

		act(() => useRemoteUnpinStore.getState().remove([sessionUiKey("session-1", "box-a")]));
		expect(result.current.data[0]?.sessions[0]?.isPinned).toBe(true);
		expect(client.getQueryData(["remote-workspaces", "box-a", "sessions"])).toBe(sessionsData);
	} finally {
		useRemoteUnpinStore.setState({ unpins: {} });
	}
});

it("marks a remote session terminated while its kill is in flight, and rolls it back when the kill fails", () => {
	const live = { id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [] };
	const { client, result } = renderCachedHost([live]);
	const sessionsKey = ["remote-workspaces", "box-a", "sessions"];
	expect(result.current.data[0]?.sessions[0]?.isTerminated).not.toBe(true);
	try {
		act(() => trackOptimisticSessionKill("session-1", "box-a"));
		expect(result.current.data[0]?.sessions[0]?.isTerminated).toBe(true);

		// A poll lands mid-kill: the mapped lists now hold the terminated row.
		act(() => client.setQueryData(sessionsKey, [{ ...live }]));
		expect(result.current.data[0]?.sessions[0]?.isTerminated).toBe(true);
	} finally {
		// The kill fails. Nothing touches this host's raw lists on rollback.
		const rawSessions = client.getQueryData(sessionsKey);
		act(() => clearOptimisticSessionKill("session-1", "box-a"));
		expect(client.getQueryData(sessionsKey)).toBe(rawSessions);
	}
	expect(result.current.data[0]?.sessions[0]?.isTerminated).not.toBe(true);
});

it("hides a remote project while its removal is in flight, even when a poll returns it", () => {
	const live = { id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [] };
	const { client, result } = renderCachedHost([live]);
	const projectsKey = ["remote-workspaces", "box-a", "projects"];
	expect(result.current.data.map((project) => project.id)).toEqual(["project-1"]);
	try {
		act(() => trackOptimisticProjectRemoval("project-1", "box-a"));
		expect(result.current.data).toEqual([]);

		// The host still lists the project while it tears it down.
		act(() => client.setQueryData(projectsKey, [{ id: "project-1", name: "Remote", path: "/remote" }]));
		expect(result.current.data).toEqual([]);
		// A local project with the same id is a different project.
		act(() => trackOptimisticProjectRemoval("project-1"));
		act(() => clearOptimisticProjectRemoval("project-1"));
		expect(result.current.data).toEqual([]);
	} finally {
		act(() => clearOptimisticProjectRemoval("project-1", "box-a"));
	}
	// Rolled back: the host's list shows it again.
	expect(result.current.data.map((project) => project.id)).toEqual(["project-1"]);
});

it("keeps a removed local project out of a list fetched while its removal is in flight", async () => {
	localGet.mockImplementation(async (path: string) => path === "/api/v1/projects"
		? { data: { projects: [{ id: "project-1", name: "Gone", path: "/gone" }, { id: "project-2", name: "Kept", path: "/kept" }] } }
		: { data: { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", prs: [] }] } });
	trackOptimisticProjectRemoval("project-1");
	try {
		const { result } = renderHook(() => useWorkspaceQuery(), { wrapper });
		await waitFor(() => expect(result.current.data).toBeDefined());
		expect(result.current.data?.map((project) => project.id)).toEqual(["project-2"]);
	} finally {
		clearOptimisticProjectRemoval("project-1");
	}
});

it("renames a remote Sessions list when the language changes", async () => {
	const { result } = renderCachedHost([{ id: "session-1", harness: "codex", status: "working", prs: [] }], []);
	expect(result.current.data.map((project) => project.name)).toEqual(["Sessions"]);
	try {
		await act(() => appI18n.changeLanguage("de"));
		expect(result.current.data.map((project) => project.name)).toEqual(["Sitzungen"]);
		expect(result.current.data[0]?.sessions[0]?.workspaceName).toBe("Sitzungen");
	} finally {
		await act(() => appI18n.changeLanguage("en"));
	}
	expect(result.current.data.map((project) => project.name)).toEqual(["Sessions"]);
});
