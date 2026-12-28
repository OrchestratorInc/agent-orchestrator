import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createHashHistory } from "@tanstack/react-router";
import { afterEach, expect, it, vi } from "vitest";
import { typeInLexicalEditor } from "../test/lexical";
import { setChatDraftBoundary } from "../lib/chat-draft-boundary";
import { sessionUiKey } from "../lib/hosts";
import { aoBridge } from "../lib/bridge";
import { restoreRecentPlaces, trackRecentPlaces } from "../lib/recent-places";
import { useUiStore } from "../stores/ui-store";

const { localGet, localPost, remoteConnect } = vi.hoisted(() => ({ localGet: vi.fn(), localPost: vi.fn(), remoteConnect: vi.fn() }));
vi.mock("../lib/api-client", async (importOriginal) => ({
	...await importOriginal<typeof import("../lib/api-client")>(),
	apiClient: { GET: localGet, POST: localPost },
	hasTrustedApiBaseUrl: () => true,
}));
vi.mock("../lib/bridge", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../lib/bridge")>();
	return { ...actual, aoBridge: { ...actual.aoBridge, remotes: { ...actual.aoBridge.remotes, connect: remoteConnect, disconnect: vi.fn() } } };
});
vi.mock("../lib/telemetry", () => ({ captureRendererEvent: vi.fn() }));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...await importOriginal<typeof import("@tanstack/react-router")>(),
	useNavigate: () => vi.fn(),
	useBlocker: () => undefined,
	// No router here: the view reads as not routed, so it takes no session panes.
	useRouterState: ({ select }: { select: (state: { matches: { params: object }[] }) => unknown }) => select({ matches: [] }),
}));
vi.mock("../hooks/useCloudCp", () => ({ useCloudCp: () => ({ ready: false, baseUrl: "", client: {} }) }));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ org: undefined, ready: false }) }));
vi.mock("../lib/shell-context", async (importOriginal) => ({ ...await importOriginal<typeof import("../lib/shell-context")>(), useShell: () => ({ daemonStatus: { state: "ready" } }) }));
vi.mock("./SessionTopbarActions", () => ({ SessionTopbarActions: () => <div data-testid="shared-shell-topbar" /> }));
vi.mock("./NotificationCenter", () => ({ NotificationCenter: () => <button aria-label="Notifications" type="button" /> }));
vi.mock("./TerminalPane", () => ({ TerminalPane: ({ session, terminalTarget, inputDisabled, createMux }: { session?: { hostId?: string; terminalHandleId?: string }; terminalTarget?: { kind: string; handleId?: string }; inputDisabled?: boolean; createMux?: () => unknown }) => <div data-testid="remote-terminal-base" data-host-id={session?.hostId ?? ""} data-terminal-handle={terminalTarget?.handleId ?? session?.terminalHandleId ?? ""} data-input-disabled={inputDisabled ? "true" : "false"} data-remote-mux={createMux ? "true" : "false"}>{session?.hostId ? baseUrlForHost(session.hostId) : "local"}</div> }));

import { baseUrlForHost, connectHost, disconnectHost } from "../lib/host-clients";
import { conversationConfigOptionsQueryKey, conversationQueryKey, refreshRemoteConversationOnce } from "../hooks/useConversation";
import { reviewerConversationQueryKey } from "../hooks/useReviewerConversation";
import { remoteWorkspaceQueryKey, workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { shellTerminalsQueryKey, shellTerminalsQueryKeyForHost } from "../hooks/useShellTerminals";
import { agentReadiness } from "../test/agent-readiness-fixtures";
import { SessionView } from "./SessionView";
import { SessionTopbarProvider } from "./SessionTopbarPortal";
import { PageTopbarSurface } from "./PageTopbar";
import { TooltipProvider } from "./ui/tooltip";
import { ShellProvider, type ShellContextValue } from "../lib/shell-context";

function renderRemoteSession(queryClient: QueryClient, hostId = "box-a") {
	return render(<QueryClientProvider client={queryClient}>
		<TooltipProvider><SessionTopbarProvider><PageTopbarSurface notifications><SessionView hostId={hostId} sessionId="session-1" /></PageTopbarSurface></SessionTopbarProvider></TooltipProvider>
	</QueryClientProvider>);
}

function localReadsBesidesDictation() {
	return localGet.mock.calls.filter(([path]) => path !== "/api/v1/dictation");
}

function conversationBody(body: Record<string, unknown> = {}) {
	return { conversationId: "conversation-1", sessionId: "session-1", harness: "codex", mode: "chat", controller: "ready", latestSequence: 1, activeBranchId: "branch-root", messages: [], activities: [], ...body };
}

afterEach(async () => {
	setChatDraftBoundary(sessionUiKey("session-1", "box-a"), "queued-edit", undefined);
	useUiStore.setState({ inspectorSessions: {} });
	await disconnectHost("box-a");
	await disconnectHost("box-b");
	vi.unstubAllGlobals();
});

it("keeps equal local, Box A, and Box B session IDs isolated through chat sends", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockImplementation(async (url: string) => url.includes("box-b")
		? { hostId: "box-b", label: "Box B", url, base: "http://127.0.0.1:4001" }
		: { hostId: "box-a", label: "Box A", url, base: "http://127.0.0.1:4000" });
	const posts: string[] = [];
	const views: { url: string; active: boolean }[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		const host = new URL(request.url).port === "4001" ? "Box B" : "Box A";
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: host, path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ messages: [{ id: "message-1", role: "assistant", text: `Reply from ${host}`, sequence: 1 }] }));
		if (path.endsWith("/conversation/messages")) {
			posts.push(request.url);
			return Response.json({ state: "accepted", turnId: `turn-${host}` }, { status: 202 });
		}
		if (path.endsWith("/chat-view")) {
			views.push({ url: request.url, active: (await request.json()).active });
			return new Response(null, { status: 204 });
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	await connectHost("http://box-b:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(conversationQueryKey("session-1"), "local-sentinel");
	const boxA = renderRemoteSession(queryClient);
	await screen.findByText("Reply from Box A");
	await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "A only");
	await userEvent.click(screen.getByRole("button", { name: "Send message" }));
	await waitFor(() => expect(posts).toContain("http://127.0.0.1:4000/api/v1/sessions/session-1/conversation/messages"));
	boxA.unmount();
	const boxB = renderRemoteSession(queryClient, "box-b");
	await screen.findByText("Reply from Box B");
	expect(screen.queryByText("Reply from Box A")).not.toBeInTheDocument();
	await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "B only");
	await userEvent.click(screen.getByRole("button", { name: "Send message" }));
	await waitFor(() => expect(posts).toContain("http://127.0.0.1:4001/api/v1/sessions/session-1/conversation/messages"));
	expect(queryClient.getQueryData(conversationQueryKey("session-1"))).toBe("local-sentinel");
	expect(queryClient.getQueryData(conversationQueryKey("session-1", "box-a"))).toBeDefined();
	expect(queryClient.getQueryData(conversationQueryKey("session-1", "box-b"))).toBeDefined();
	expect(localReadsBesidesDictation()).toEqual([]);
	expect(localPost).not.toHaveBeenCalled();
	boxB.unmount();
	await waitFor(() => expect(views).toEqual(expect.arrayContaining([
		{ url: "http://127.0.0.1:4000/api/v1/sessions/session-1/chat-view", active: true },
		{ url: "http://127.0.0.1:4000/api/v1/sessions/session-1/chat-view", active: false },
		{ url: "http://127.0.0.1:4001/api/v1/sessions/session-1/chat-view", active: true },
		{ url: "http://127.0.0.1:4001/api/v1/sessions/session-1/chat-view", active: false },
	])));
});

const HOST_AWAY = "Not connected to the host. Your message stays here; send it once the host reconnects.";

it("keeps a remote chat readable and open for typing while its host is away, and sends only once it is back", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const posts: string[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/conversation/messages")) {
			posts.push(request.url);
			return Response.json({ state: "accepted", turnId: "turn-1" }, { status: 202 });
		}
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody());
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderRemoteSession(queryClient);
	await screen.findByRole("combobox", { name: "Message the agent" });
	await act(async () => { await disconnectHost("box-a"); });
	expect(queryClient.getQueryData(conversationQueryKey("session-1", "box-a"))).toBeDefined();
	expect(screen.getByTestId("session-detail")).toBeInTheDocument();
	expect(await screen.findByText(HOST_AWAY)).toBeInTheDocument();
	const field = screen.getByRole("combobox", { name: "Message the agent" });
	await typeInLexicalEditor(field, "typed while away");
	expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
	fireEvent.keyDown(field, { key: "Enter" });
	expect(await screen.findByRole("alert")).toHaveTextContent(HOST_AWAY);
	// The refused read of the outage must not take the chat away while the first read after it runs.
	await act(async () => { await queryClient.refetchQueries({ queryKey: remoteWorkspaceQueryKey("box-a") }); });
	expect(queryClient.getQueryState(remoteWorkspaceQueryKey("box-a"))?.status).toBe("error");
	await act(async () => { await connectHost("http://box-a:3001"); });
	expect(screen.getByTestId("session-detail")).toBeInTheDocument();
	expect(screen.queryByTestId("session-missing")).not.toBeInTheDocument();
	await waitFor(() => expect(screen.getByRole("button", { name: "Send message" })).toBeEnabled());
	expect(posts).toEqual([]);
	await userEvent.click(screen.getByRole("button", { name: "Send message" }));
	await waitFor(() => expect(posts).toEqual(["http://127.0.0.1:4000/api/v1/sessions/session-1/conversation/messages"]));
	expect(localReadsBesidesDictation()).toEqual([]);
	expect(localPost).not.toHaveBeenCalled();
});

it("waits for the next list read before calling a session that just moved here missing", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	let release = () => {};
	const gate = new Promise<void>((resolve) => { release = resolve; });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const path = new URL((input instanceof Request ? input : new Request(input)).url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) {
			await gate;
			return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] });
		}
		if (path.endsWith("/conversation")) return Response.json(conversationBody());
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(remoteWorkspaceQueryKey("box-a"), [], { updatedAt: 0 });
	renderRemoteSession(queryClient);
	await waitFor(() => expect(queryClient.isFetching({ queryKey: remoteWorkspaceQueryKey("box-a") })).toBe(1));
	expect(screen.queryByTestId("session-missing")).not.toBeInTheDocument();
	await act(async () => { release(); });
	expect(await screen.findByTestId("session-detail")).toBeInTheDocument();
	expect(screen.queryByTestId("session-missing")).not.toBeInTheDocument();
});

it.each(["disconnected", "upstream unavailable"])("pauses provider polling while the host is %s and resumes after reconnect", async (outage) => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	let offline = false;
	let catalogReads = 0;
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		const unavailable = () => Response.json({ code: "UPSTREAM_UNAVAILABLE", message: "The host could not be reached" }, { status: 502 });
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return offline && outage === "upstream unavailable"
			? unavailable()
			: Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "idle", mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody({
			capabilities: ["config_options"], settings: { model: "model-1", approvalMode: "default" },
			messages: [{ id: "saved", role: "assistant", text: "Saved answer", sequence: 1 }],
		}));
		if (path.endsWith("/config-options")) {
			catalogReads++;
			return offline ? unavailable() : Response.json({ options: [] });
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const catalogKey = conversationConfigOptionsQueryKey("session-1", "box-a");
	renderRemoteSession(queryClient);
	await screen.findByText("Saved answer");
	await waitFor(() => expect(queryClient.getQueryState(catalogKey)?.status).toBe("success"));

	offline = true;
	await act(async () => {
		if (outage === "disconnected") await disconnectHost("box-a");
		else await queryClient.invalidateQueries({ queryKey: remoteWorkspaceQueryKey("box-a") });
	});
	expect(await screen.findByText(HOST_AWAY)).toBeInTheDocument();
	expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
	await waitFor(() => expect(queryClient.getQueryCache().find({ queryKey: catalogKey })?.isActive()).toBe(false));
	const readsBeforePoll = catalogReads;
	await act(async () => { await queryClient.refetchQueries({ queryKey: catalogKey, exact: true }); });
	expect(catalogReads).toBe(readsBeforePoll);
	expect(screen.queryByRole("alert")).not.toBeInTheDocument();

	offline = false;
	await act(async () => {
		if (outage === "disconnected") await connectHost("http://box-a:3001");
		else await queryClient.invalidateQueries({ queryKey: remoteWorkspaceQueryKey("box-a") });
	});
	await waitFor(() => expect(screen.queryByText(HOST_AWAY)).not.toBeInTheDocument());
	await waitFor(() => expect(catalogReads).toBeGreaterThan(readsBeforePoll));
	expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	expect(localReadsBesidesDictation()).toEqual([]);
	expect(localPost).not.toHaveBeenCalled();
});

it("hides the stale stopped-agent banner while the host is away and brings it back after", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ controller: "stopped" }));
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	renderRemoteSession(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
	expect(await screen.findByRole("alert")).toHaveTextContent("The agent controller stopped");
	expect(screen.getByRole("button", { name: "Open shell" })).toBeInTheDocument();
	await act(async () => { await disconnectHost("box-a"); });
	expect(await screen.findByText(HOST_AWAY)).toBeInTheDocument();
	// The band slides down behind the chat box before it goes.
	await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
	expect(screen.queryByRole("button", { name: "Open shell" })).not.toBeInTheDocument();
	await act(async () => { await connectHost("http://box-a:3001"); });
	expect(await screen.findByRole("button", { name: "Open shell" })).toBeInTheDocument();
});

it("shows the host as offline above the chat while it is away, with Retry", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ messages: [{ id: "saved", role: "assistant", text: "Saved answer", sequence: 1 }] }));
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const retryRemoteHosts = vi.fn();
	const shell = { remoteHosts: [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001", status: "offline" }], retryRemoteHosts } as unknown as ShellContextValue;
	render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
		<ShellProvider value={shell}><TooltipProvider><SessionTopbarProvider><PageTopbarSurface notifications><SessionView hostId="box-a" sessionId="session-1" /></PageTopbarSurface></SessionTopbarProvider></TooltipProvider></ShellProvider>
	</QueryClientProvider>);
	expect(await screen.findByText("Saved answer")).toBeInTheDocument();
	expect(screen.queryByTestId("host-offline")).not.toBeInTheDocument();
	await act(async () => { await disconnectHost("box-a"); });
	expect(await screen.findByTestId("host-offline")).toHaveTextContent("Connecting to Box A…");
	await userEvent.click(screen.getByRole("button", { name: "Retry Box A" }));
	expect(retryRemoteHosts).toHaveBeenCalledOnce();
	await act(async () => { await connectHost("http://box-a:3001"); });
	await waitFor(() => expect(screen.queryByTestId("host-offline")).not.toBeInTheDocument());
});

it("says access was rejected and offers to pair again once a refusing host's sessions are forgotten", async () => {
	const shell = { remoteHosts: [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001", status: "offline", failureReason: "unauthorized" }], retryRemoteHosts: vi.fn() } as unknown as ShellContextValue;
	render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
		<ShellProvider value={shell}><TooltipProvider><SessionTopbarProvider><PageTopbarSurface notifications><SessionView hostId="box-a" sessionId="session-1" /></PageTopbarSurface></SessionTopbarProvider></TooltipProvider></ShellProvider>
	</QueryClientProvider>);
	expect(await screen.findByRole("status")).toHaveTextContent("Access rejected");
	expect(screen.getByRole("button", { name: "Pair again" })).toBeInTheDocument();
});

it("steps off a session reopened from the last run when its host refuses access", async () => {
	vi.spyOn(aoBridge.recentPlaces, "read").mockReturnValueOnce({ at: 1, places: [{ at: 0, href: "/usage" }, { at: 1, href: "/host/box-a/session/session-1" }] });
	await restoreRecentPlaces();
	const history = createHashHistory();
	const stop = trackRecentPlaces(history);
	const shell = { remoteHostsSettled: true, remoteHosts: [{ hostId: "box-a", label: "Box A", url: "http://box-a:3001", status: "offline", failureReason: "unauthorized" }], retryRemoteHosts: vi.fn() } as unknown as ShellContextValue;
	render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
		<ShellProvider value={shell}><TooltipProvider><SessionTopbarProvider><PageTopbarSurface notifications><SessionView hostId="box-a" sessionId="session-1" /></PageTopbarSurface></SessionTopbarProvider></TooltipProvider></ShellProvider>
	</QueryClientProvider>);
	await waitFor(() => expect(history.location.pathname).toBe("/usage"));
	expect(screen.queryByRole("button", { name: "Pair again" })).not.toBeInTheDocument();
	stop();
	history.destroy();
	window.history.pushState(null, "", "/");
});

it("resumes an exited remote agent on its own host when the chat opens, without the stopped banner", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const resumes: string[] = [];
	let resumed = false;
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) {
			const state = resumed ? "idle" : "exited";
			return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: state, activity: { state }, mode: "chat", prs: [] }] });
		}
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ controller: resumed ? "ready" : "stopped" }));
		if (path.endsWith("/resume-agent")) {
			resumes.push(request.url);
			resumed = true;
			return Response.json({});
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	renderRemoteSession(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
	await waitFor(() => expect(resumes).toEqual(["http://127.0.0.1:4000/api/v1/sessions/session-1/resume-agent"]));
	expect(screen.queryByText("The agent controller stopped")).not.toBeInTheDocument();
	await waitFor(() => expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "true"));
	expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	expect(resumes).toHaveLength(1);
	expect(localPost).not.toHaveBeenCalled();
});

it.each([
	{ status: 503, code: "UPSTREAM_UNAVAILABLE", reason: "the host is restarting", requests: 2 },
	{ status: 500, code: "HARNESS_START_FAILED", reason: "codex is not installed", requests: 1 },
	{ status: 409, code: "WORKSPACE_LOCKED", reason: "the workspace is locked", requests: 1 },
])("shows why a remote resume failed after $requests request(s) when it answers $status", async ({ status, code, reason, requests }) => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const resumes: string[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "exited", activity: { state: "exited" }, mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ controller: "stopped" }));
		if (path.endsWith("/resume-agent")) {
			resumes.push(request.url);
			return Response.json({ code, message: reason }, { status });
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	vi.useFakeTimers({ shouldAdvanceTime: true });
	try {
		renderRemoteSession(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
		await waitFor(() => expect(resumes).toHaveLength(1));
		await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
		expect(await screen.findByText(new RegExp(reason))).toBeInTheDocument();
		expect(screen.getByText("The agent controller stopped")).toBeInTheDocument();
		expect(resumes).toHaveLength(requests);
	} finally {
		vi.useRealTimers();
	}
});

it("drops the automatic retry when the remote chat closes during the wait", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const resumes: string[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "exited", activity: { state: "exited" }, mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ controller: "stopped" }));
		if (path.endsWith("/resume-agent")) {
			resumes.push(request.url);
			return Response.json({ code: "UPSTREAM_UNAVAILABLE", message: "the host is restarting" }, { status: 503 });
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	vi.useFakeTimers({ shouldAdvanceTime: true });
	try {
		const view = renderRemoteSession(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
		await waitFor(() => expect(resumes).toHaveLength(1));
		view.unmount();
		await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
	} finally {
		vi.useRealTimers();
	}
	await act(async () => {});
	expect(resumes).toHaveLength(1);
});

it.each(["AGENT_NOT_EXITED", "AGENT_RESUME_IN_PROGRESS"])("counts a retry that answers %s as resumed", async (retryCode) => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const resumes: string[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "exited", activity: { state: "exited" }, mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ controller: "stopped" }));
		if (path.endsWith("/resume-agent")) {
			resumes.push(request.url);
			return resumes.length === 1
				? Response.json({ code: "UPSTREAM_TIMEOUT", message: "the host did not answer in time" }, { status: 504 })
				: Response.json({ code: retryCode, message: "agent is still running" }, { status: 409 });
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	vi.useFakeTimers({ shouldAdvanceTime: true });
	try {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		renderRemoteSession(queryClient);
		await waitFor(() => expect(resumes).toHaveLength(1));
		await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
		await waitFor(() => expect(resumes).toHaveLength(2));
		await waitFor(() => expect(queryClient.isMutating()).toBe(0));
		expect(screen.queryByText(/already running|already resuming/)).not.toBeInTheDocument();
		expect(screen.queryByText(/did not answer in time/)).not.toBeInTheDocument();
	} finally {
		vi.useRealTimers();
	}
});

it("resumes a remote agent that exited after a still-fresh host list read when the chat opens again", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const resumes: string[] = [];
	let state = "idle";
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: state, activity: { state }, mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ controller: state === "exited" ? "stopped" : "ready" }));
		if (path.endsWith("/resume-agent")) {
			resumes.push(request.url);
			state = "idle";
			return Response.json({});
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
	const first = renderRemoteSession(queryClient);
	await waitFor(() => expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "true"));
	first.unmount();
	state = "exited";
	expect(queryClient.getQueryState(remoteWorkspaceQueryKey("box-a"))?.isInvalidated).toBe(false);
	renderRemoteSession(queryClient);
	await waitFor(() => expect(resumes).toEqual(["http://127.0.0.1:4000/api/v1/sessions/session-1/resume-agent"]));
	await waitFor(() => expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "true"));
	expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("resumes an agent that exited while its host was away once a read after the reconnect shows it", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const resumes: string[] = [];
	let state = "idle";
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: state, activity: { state }, mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ controller: state === "exited" ? "stopped" : "ready" }));
		if (path.endsWith("/resume-agent")) {
			resumes.push(request.url);
			state = "idle";
			return Response.json({});
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
	const first = renderRemoteSession(queryClient);
	await waitFor(() => expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "true"));
	first.unmount();
	await act(async () => { await disconnectHost("box-a"); });
	state = "exited";
	renderRemoteSession(queryClient);
	expect(await screen.findByText(HOST_AWAY)).toBeInTheDocument();
	await act(async () => { await connectHost("http://box-a:3001"); });
	await waitFor(() => expect(resumes).toEqual(["http://127.0.0.1:4000/api/v1/sessions/session-1/resume-agent"]));
	await waitFor(() => expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "true"));
	expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("decides from a read sent after the reconnect, not one already in flight from before it", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const resumes: string[] = [];
	let state = "idle";
	let hold: Promise<void> | undefined;
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) {
			const seen = state;
			await hold;
			return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: seen, activity: { state: seen }, mode: "chat", prs: [] }] });
		}
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ controller: state === "exited" ? "stopped" : "ready" }));
		if (path.endsWith("/resume-agent")) {
			resumes.push(request.url);
			state = "idle";
			return Response.json({});
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
	const first = renderRemoteSession(queryClient);
	await waitFor(() => expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "true"));
	first.unmount();
	let release = () => {};
	hold = new Promise((resolve) => { release = resolve; });
	void queryClient.refetchQueries({ queryKey: remoteWorkspaceQueryKey("box-a") });
	await act(async () => { await disconnectHost("box-a"); });
	state = "exited";
	hold = undefined;
	renderRemoteSession(queryClient);
	expect(await screen.findByText(HOST_AWAY)).toBeInTheDocument();
	await act(async () => { await connectHost("http://box-a:3001"); });
	await act(async () => { release(); });
	await waitFor(() => expect(resumes).toEqual(["http://127.0.0.1:4000/api/v1/sessions/session-1/resume-agent"]));
});

it("cancels a first host-list read still in flight from before the reconnect", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const resumes: string[] = [];
	let state = "idle";
	let release = () => {};
	let hold: Promise<void> | undefined = new Promise((resolve) => { release = resolve; });
	let held = 0;
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) {
			const seen = state;
			const wait = hold;
			if (wait) held += 1;
			await wait;
			return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: seen, activity: { state: seen }, mode: "chat", prs: [] }] });
		}
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ controller: state === "exited" ? "stopped" : "ready" }));
		if (path.endsWith("/resume-agent")) {
			resumes.push(request.url);
			state = "idle";
			return Response.json({});
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	renderRemoteSession(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
	await waitFor(() => expect(held).toBe(1));
	await act(async () => { await disconnectHost("box-a"); });
	state = "exited";
	hold = undefined;
	await act(async () => { await connectHost("http://box-a:3001"); });
	await act(async () => { release(); });
	await waitFor(() => expect(resumes).toEqual(["http://127.0.0.1:4000/api/v1/sessions/session-1/resume-agent"]));
});

it("keeps the opening for a later read when the first read after a reconnect fails on an idle saved list", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const resumes: string[] = [];
	let state = "idle";
	let failing = false;
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) {
			if (failing) return Response.json({ code: "INTERNAL", message: "list failed" }, { status: 500 });
			return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: state, activity: { state }, mode: "chat", prs: [] }] });
		}
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ controller: state === "exited" ? "stopped" : "ready" }));
		if (path.endsWith("/resume-agent")) {
			resumes.push(request.url);
			state = "idle";
			return Response.json({});
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 10_000 } } });
	const first = renderRemoteSession(queryClient);
	await waitFor(() => expect(screen.getByRole("combobox", { name: "Message the agent" })).toHaveAttribute("contenteditable", "true"));
	first.unmount();
	await act(async () => { await disconnectHost("box-a"); });
	state = "exited";
	failing = true;
	renderRemoteSession(queryClient);
	expect(await screen.findByText(HOST_AWAY)).toBeInTheDocument();
	await act(async () => { await connectHost("http://box-a:3001"); });
	await waitFor(() => expect(queryClient.getQueryState(remoteWorkspaceQueryKey("box-a"))?.status).toBe("error"));
	expect(resumes).toEqual([]);
	failing = false;
	await act(async () => { await queryClient.invalidateQueries({ queryKey: remoteWorkspaceQueryKey("box-a") }); });
	await waitFor(() => expect(resumes).toEqual(["http://127.0.0.1:4000/api/v1/sessions/session-1/resume-agent"]));
});

it("waits for an away host to come back before resuming its exited agent", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const resumes: string[] = [];
	let releaseTransition = () => {};
	const transitionHeld = new Promise<void>((resolve) => { releaseTransition = resolve; });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "exited", activity: { state: "exited" }, mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody({ controller: "stopped" }));
		if (path.endsWith("/interface-transition")) {
			await transitionHeld;
			return Response.json({});
		}
		if (path.endsWith("/resume-agent")) {
			resumes.push(request.url);
			return Response.json({});
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	renderRemoteSession(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
	await screen.findByRole("combobox", { name: "Message the agent" });
	await act(async () => { await disconnectHost("box-a"); });
	await act(async () => { releaseTransition(); });
	expect(await screen.findByText(HOST_AWAY)).toBeInTheDocument();
	expect(resumes).toEqual([]);
	await act(async () => { await connectHost("http://box-a:3001"); });
	await waitFor(() => expect(resumes).toEqual(["http://127.0.0.1:4000/api/v1/sessions/session-1/resume-agent"]));
});

it("locks the last saved chat when the upstream daemon fails but its proxy remains connected", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	let upstreamFailed = false;
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) {
			return upstreamFailed
				? Response.json({ error: "unavailable", code: "UPSTREAM_UNAVAILABLE", message: "The host could not be reached" }, { status: 502 })
				: Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] });
		}
		if (path.endsWith("/conversation")) return Response.json(conversationBody());
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderRemoteSession(queryClient);
	await screen.findByRole("combobox", { name: "Message the agent" });
	upstreamFailed = true;
	await act(async () => { await queryClient.invalidateQueries({ queryKey: remoteWorkspaceQueryKey("box-a") }); });
	expect(queryClient.getQueryData(remoteWorkspaceQueryKey("box-a"))).toBeDefined();
	expect(await screen.findByText(HOST_AWAY)).toBeInTheDocument();
	expect(screen.getByTestId("session-detail")).toBeInTheDocument();
	expect(screen.getByRole("button", { name: "Send message" })).toBeDisabled();
	expect(localReadsBesidesDictation()).toEqual([]);
	expect(localPost).not.toHaveBeenCalled();
});

it.each([
	[401, { error: "unauthorized", code: "BAD_PASSWORD" }, "The host rejected this device"],
	[426, { error: "incompatible", code: "HOST_API_INCOMPATIBLE" }, "Orchestrator versions are incompatible"],
	[502, { error: "unavailable", code: "HOST_IDENTITY_UNVERIFIED", message: "Host identity changed" }, "Can't reach this host"],
])("explains remote session HTTP %i failures while its proxy is still connected", async (status, body, message) => {
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		return Response.json(new URL(request.url).pathname.endsWith("/projects")
			? { projects: [{ id: "project-1", name: "Remote", path: "/remote" }] }
			: body, { status: new URL(request.url).pathname.endsWith("/projects") ? 200 : status });
	}));
	await connectHost("http://box-a:3001");
	renderRemoteSession(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
	await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(message));
});

it("resolves an approval and interrupts Box B despite equal IDs on Box A and local", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockImplementation(async (url: string) => url.includes("box-b")
		? { hostId: "box-b", label: "Box B", url, base: "http://127.0.0.1:4001" }
		: { hostId: "box-a", label: "Box A", url, base: "http://127.0.0.1:4000" });
	const posts: string[] = [];
	let conversationReads = 0;
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) {
			conversationReads++;
			return Response.json(conversationBody({ controller: "busy", turns: [{ id: "turn-1", state: "running", requestedAt: "2026-09-28T00:00:00Z" }], activities: conversationReads === 1 ? [{
				id: "approval-1", turnId: "turn-1", sequence: 1, revision: 1, activityKind: "approval", status: "pending", summary: "Run command", requestId: "acp:host:1",
				detail: { command: "npm test", decisions: [{ id: "allow-once", label: "Allow once", kind: "allow_once" }] }, createdAt: "2026-09-28T00:00:00Z",
			}] : [] }));
		}
		if (request.method === "POST") {
			posts.push(request.url);
			return new Response(null, { status: 204 });
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	await connectHost("http://box-b:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(conversationQueryKey("session-1"), "local-sentinel");
	renderRemoteSession(queryClient, "box-b");
	const approval = await screen.findByRole("group", { name: "Do you want to run this command?" });
	await userEvent.click(within(approval).getByRole("button", { name: /Allow once/ }));
	await waitFor(() => expect(posts.some((url) => url.endsWith("/conversation/approvals/acp%3Ahost%3A1/resolve"))).toBe(true));
	await waitFor(() => expect(screen.queryByRole("group", { name: "Do you want to run this command?" })).not.toBeInTheDocument());
	await userEvent.click(screen.getByRole("button", { name: "Stop turn" }));
	await waitFor(() => expect(posts).toContain("http://127.0.0.1:4001/api/v1/sessions/session-1/conversation/interrupt"));
	expect(posts.every((url) => url.startsWith("http://127.0.0.1:4001/"))).toBe(true);
	expect(queryClient.getQueryData(conversationQueryKey("session-1"))).toBe("local-sentinel");
	expect(localReadsBesidesDictation()).toEqual([]);
	expect(localPost).not.toHaveBeenCalled();
});

it("shows a normal inspector and reads its changed files from the remote host only", async () => {
	HTMLElement.prototype.scrollTo = vi.fn();
	const requests: string[] = [];
	localGet.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		requests.push(request.url);
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", displayName: "Fix login", harness: "codex", status: "working", mode: "chat", branch: "fix/login", prs: [{ url: "https://github.com/acme/app/pull/42", number: 42, state: "open", ci: "passing", review: "none", mergeability: "mergeable", reviewComments: false, updatedAt: "2026-09-28T00:00:00Z" }] }] });
		if (path.endsWith("/conversation")) return Response.json(conversationBody());
		if (path.endsWith("/workspace/manifest")) return Response.json({
			sessionId: "session-1", workspaceVersion: "version-1",
			files: [{ path: "app/page.tsx", status: "modified", additions: 1, deletions: 1, size: 6, binary: false }],
			sections: { committed: [], staged: [], unstaged: [{ path: "app/page.tsx", status: "modified", additions: 1, deletions: 1, size: 6, binary: false }], untracked: [] },
			commits: [], summary: { additions: 1, deletions: 1, files: 1 }, truncated: false,
		});
		if (path.endsWith("/workspace/history")) return Response.json({ sessionId: "session-1", commits: [] });
		if (path.endsWith("/workspace/diffs")) return Response.json({
			sessionId: "session-1", workspaceVersion: "version-1",
			groups: [{ repository: "", patch: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@ -1 +1 @@\n-old\n+new\n", truncated: false, includedPaths: ["app/page.tsx"], deferred: [] }],
		});
		if (path.endsWith("/workspace/file")) return Response.json({ path: "app/page.tsx", diff: "@@ -1 +1 @@\n-old\n+new", content: "new", binary: false, contentTruncated: false, diffTruncated: false });
		throw new Error(`Unexpected request ${request.url}`);
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(workspaceQueryKey, []);
	renderRemoteSession(queryClient);
	await userEvent.click(await screen.findByRole("button", { name: "Open inspector panel" }));
	expect(await screen.findByRole("complementary", { name: "Session inspector" })).toBeInTheDocument();
	const resizeHandle = screen.getByTestId("inspector-resize-handle");
	const inspector = screen.getByTestId("panel-inspector");
	const initialWidth = Number.parseInt(inspector.style.getPropertyValue("--ao-inspector-w"), 10);
	fireEvent.pointerDown(resizeHandle, { pointerId: 1, clientX: 1000 });
	fireEvent.pointerMove(window, { pointerId: 1, clientX: 900 });
	fireEvent.pointerUp(window, { pointerId: 1, clientX: 900 });
	expect(inspector.style.getPropertyValue("--ao-inspector-w")).toBe(`${initialWidth + 100}px`);
	await screen.findByRole("combobox", { name: "Message the agent" });
	expect(screen.getByText("Box A")).toBeInTheDocument();
	expect(screen.getByRole("button", { name: /^PR #42.*Fix login/ })).toBeInTheDocument();
	await userEvent.click(await screen.findByTestId("inspector-add-tab"));
	await userEvent.click(await screen.findByTestId("inspector-launcher-item-files"));
	expect(await screen.findByRole("region", { name: "Session files" })).toBeInTheDocument();
	await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
	await userEvent.click(await screen.findByRole("menuitem", { name: "Open full file" }));
	expect(screen.getByRole("tab", { name: "page.tsx" })).toBeInTheDocument();
	expect(screen.getByTestId("session-file-workspace")).toBeInTheDocument();
	await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
	expect(screen.getByTestId("files-popout-topbar")).toBeInTheDocument();
	await userEvent.click(screen.getByRole("button", { name: "Return to panel" }));
	expect(requests).toContain("http://127.0.0.1:4000/api/v1/sessions/session-1/workspace/manifest");
	expect(requests).toContain("http://127.0.0.1:4000/api/v1/sessions/session-1/workspace/diffs");
	await waitFor(() => expect(requests.some((url) => url.startsWith("http://127.0.0.1:4000/api/v1/sessions/session-1/workspace/file?path="))).toBe(true));
	expect(localReadsBesidesDictation()).toEqual([]);
	await userEvent.click(screen.getByRole("button", { name: "Close inspector panel" }));
	expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-state", "collapsed");
	await userEvent.click(screen.getByRole("button", { name: "Open inspector panel" }));
	expect(screen.getByRole("complementary", { name: "Session inspector" })).toBeInTheDocument();
});

it("opens the frontend file from an absolute remote turn diff without a cwd", async () => {
	HTMLElement.prototype.scrollTo = vi.fn();
	localGet.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const expectedPath = "frontend/src/index.ts";
	const files = ["backend", "frontend"].map((name) => ({ path: `${name}/src/index.ts`, status: "added", additions: 1, deletions: 0, size: 4, binary: false }));
	const fileRequests: string[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const url = new URL(request.url);
		if (url.pathname.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (url.pathname.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", displayName: "Edit index", harness: "codex", status: "working", mode: "chat", prs: [] }] });
		if (url.pathname.endsWith("/conversation")) return Response.json(conversationBody({
			turns: [{ id: "turn-1", state: "completed", requestedAt: "2026-09-28T00:00:00Z", diff: { files: [{ path: `/home/ao/.ao/data/worktrees/demo/session-1/${expectedPath}`, status: "added", additions: 1, deletions: 0 }] } }],
			messages: [{ id: "message-1", turnId: "turn-1", role: "assistant", origin: "provider", text: "Changed index.", sequence: 1, revision: 0, streaming: false, createdAt: "2026-09-28T00:00:01Z" }],
		}));
		if (url.pathname.endsWith("/workspace/manifest")) return Response.json({ sessionId: "session-1", workspaceVersion: "version-1", files, sections: { committed: [], staged: [], unstaged: [], untracked: files }, commits: [], summary: { additions: 2, deletions: 0, files: 2 }, truncated: false });
		if (url.pathname.endsWith("/workspace/history")) return Response.json({ sessionId: "session-1", commits: [] });
		// The daemon, which knows the worktree root, maps the absolute path; the
		// file list alone cannot tell backend/src/index.ts from frontend/src/index.ts.
		if (url.pathname.endsWith("/workspace/resolve")) {
			return url.searchParams.get("path") === `/home/ao/.ao/data/worktrees/demo/session-1/${expectedPath}`
				? Response.json({ sessionId: "session-1", kind: "workspace", path: expectedPath })
				: Response.json({ sessionId: "session-1", kind: "outside", path: "" });
		}
		if (url.pathname.endsWith("/workspace/file")) {
			fileRequests.push(url.searchParams.get("path") ?? "");
			return url.searchParams.get("path") === expectedPath
				? Response.json({ path: expectedPath, diff: "", content: "edit", binary: false, contentTruncated: false, diffTruncated: false })
				: Response.json({ error: "Workspace file not found" }, { status: 404 });
		}
		throw new Error(`Unexpected request ${request.url}`);
	}));
	await connectHost("http://box-a:3001");
	renderRemoteSession(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
	await userEvent.click(await screen.findByRole("button", { name: "Open src/index.ts in Files" }));
	await waitFor(() => expect(fileRequests).toContain(expectedPath));
	expect(fileRequests.every((path) => path === expectedPath)).toBe(true);
	expect(localReadsBesidesDictation()).toEqual([]);
});

it.each([
	// A daemon that knows the file is outside says so without leaving a tab that
	// can only repeat it; an older one cannot say, so the file pane does.
	["a daemon that places the path outside the session", () => Response.json({ sessionId: "session-1", kind: "outside", path: "" }), "toast"],
	["an older daemon without the resolve route", () => Response.json({ error: "Not found" }, { status: 404 }), "tab"],
] as const)("does not open a same-named workspace file for an absolute Markdown link on %s", async (_name, resolveResponse, notice) => {
	HTMLElement.prototype.scrollTo = vi.fn();
	localGet.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const files = [{ path: "README.md", status: "modified", additions: 1, deletions: 0, size: 4, binary: false }];
	const resolveRequests: string[] = [];
	const fileRequests: string[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const url = new URL(request.url);
		if (url.pathname.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (url.pathname.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", displayName: "Edit readme", harness: "codex", status: "working", mode: "chat", prs: [] }] });
		if (url.pathname.endsWith("/conversation")) return Response.json(conversationBody({
			turns: [{ id: "turn-1", state: "completed", requestedAt: "2026-09-28T00:00:00Z" }],
			messages: [{ id: "message-1", turnId: "turn-1", role: "assistant", origin: "provider", text: "See [the other readme](/other-repo/README.md).", sequence: 1, revision: 0, streaming: false, createdAt: "2026-09-28T00:00:01Z" }],
		}));
		if (url.pathname.endsWith("/workspace/manifest")) return Response.json({ sessionId: "session-1", workspaceVersion: "version-1", files, sections: { committed: [], staged: [], unstaged: files, untracked: [] }, commits: [], summary: { additions: 1, deletions: 0, files: 1 }, truncated: false });
		if (url.pathname.endsWith("/workspace/history")) return Response.json({ sessionId: "session-1", commits: [] });
		if (url.pathname.endsWith("/workspace/resolve")) {
			resolveRequests.push(url.searchParams.get("path") ?? "");
			return resolveResponse();
		}
		if (url.pathname.endsWith("/workspace/file")) {
			fileRequests.push(url.searchParams.get("path") ?? "");
			return Response.json({ path: "README.md", diff: "", content: "session readme", binary: false, contentTruncated: false, diffTruncated: false });
		}
		throw new Error(`Unexpected request ${request.url}`);
	}));
	await connectHost("http://box-a:3001");
	renderRemoteSession(new QueryClient({ defaultOptions: { queries: { retry: false } } }));
	await userEvent.click(await screen.findByRole("link", { name: "the other readme" }));
	const outsideMessage = "This file is outside the session's workspace, so it can't be opened here.";
	if (notice === "toast") {
		await waitFor(() => expect(useUiStore.getState().globalToast?.title).toBe(outsideMessage));
		expect(useUiStore.getState().globalToast?.body).toBe("/other-repo/README.md");
		expect(screen.queryByText(outsideMessage)).not.toBeInTheDocument();
	} else {
		expect(await screen.findByText(outsideMessage)).toBeInTheDocument();
	}
	expect(resolveRequests).toEqual(["/other-repo/README.md"]);
	expect(fileRequests).toEqual([]);
	expect(localReadsBesidesDictation()).toEqual([]);
});

it("baselines previews separately when the same session ID is viewed on another host", async () => {
	remoteConnect.mockImplementation(async (url: string) => url.includes("box-b")
		? { hostId: "box-b", label: "Box B", url, base: "http://127.0.0.1:4001" }
		: { hostId: "box-a", label: "Box A", url, base: "http://127.0.0.1:4000" });
	const revisions = { "4000": 1, "4001": 5 };
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		if (url.pathname.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (url.pathname.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", previewUrl: "http://127.0.0.1:4600/", previewRevision: revisions[url.port as keyof typeof revisions], prs: [] }] });
		if (url.pathname.endsWith("/conversation")) return Response.json(conversationBody());
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	await connectHost("http://box-b:3001");
	const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	const view = renderRemoteSession(client);
	await screen.findByRole("combobox", { name: "Message the agent" });
	expect(useUiStore.getState().inspectorSessions[sessionUiKey("session-1", "box-a")]?.view).toBe("summary");
	view.rerender(<QueryClientProvider client={client}>
		<TooltipProvider><SessionTopbarProvider><PageTopbarSurface notifications><SessionView hostId="box-b" sessionId="session-1" /></PageTopbarSurface></SessionTopbarProvider></TooltipProvider>
	</QueryClientProvider>);
	await waitFor(() => expect(client.getQueryData(remoteWorkspaceQueryKey("box-b"))).toBeDefined());
	expect(useUiStore.getState().inspectorSessions[sessionUiKey("session-1", "box-b")]?.view).toBe("summary");
	revisions["4001"]++;
	await act(async () => { await client.invalidateQueries({ queryKey: remoteWorkspaceQueryKey("box-b") }); });
	await waitFor(() => expect(useUiStore.getState().inspectorSessions[sessionUiKey("session-1", "box-b")]?.view).toBe("browser"));
	expect(useUiStore.getState().inspectorSessions[sessionUiKey("session-1", "box-a")]?.view).toBe("summary");
	expect(useUiStore.getState().inspectorSessions["session-1"]).toBeUndefined();
});

it("automatically reveals a remote preview after session data finishes loading", async () => {
	HTMLElement.prototype.scrollTo = vi.fn();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	let previewStarted = false;
	let sessionReads = 0;
	let releaseInitialSessions!: () => void;
	const initialSessions = new Promise<void>((resolve) => { releaseInitialSessions = resolve; });
	let emitTabs: ((state: { viewId: string; activeTabId: string; tabs: { id: string; url: string; title: string; active: boolean }[] }) => void) | undefined;
	const resolvePreview = vi.spyOn(aoBridge.remotes, "previewUrl").mockResolvedValue("http://ao-preview.localhost/");
	const ensure = vi.spyOn(window.ao!.browser, "ensure");
	const onTabsState = vi.spyOn(window.ao!.browser, "onTabsState").mockImplementation((listener) => {
		emitTabs = listener;
		return () => { emitTabs = undefined; };
	});
	const navigate = vi.spyOn(window.ao!.browser, "navigate").mockImplementation(async ({ viewId, url }) => {
		emitTabs?.({ viewId, activeTabId: "t1", tabs: [{ id: "t1", url, title: "QA preview", active: true }] });
		return { viewId, url, title: "Orchestrator preview", canGoBack: false, canGoForward: false, isLoading: false };
	});
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const { pathname: path, searchParams } = new URL(input instanceof Request ? input.url : String(input));
		if (searchParams.get("kind") === "subagent") return Response.json({ sessions: [] });
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) {
			sessionReads++;
			if (sessionReads === 1) await initialSessions;
			return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", previewUrl: previewStarted ? "http://127.0.0.1:4600/" : "", previewRevision: previewStarted ? 1 : 0, prs: [] }] });
		}
		if (path.endsWith("/conversation")) return Response.json(conversationBody());
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderRemoteSession(queryClient);
	await waitFor(() => expect(ensure).toHaveBeenCalledWith("remote:box-a:session-1", false));
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
	releaseInitialSessions();
	await screen.findByRole("combobox", { name: "Message the agent" });
	expect(sessionReads).toBe(1);
	expect(useUiStore.getState().inspectorSessions[sessionUiKey("session-1", "box-a")]?.view).toBe("summary");
	previewStarted = true;
	await act(async () => { await queryClient.invalidateQueries({ queryKey: remoteWorkspaceQueryKey("box-a") }); });
	await waitFor(() => expect(navigate).toHaveBeenCalledWith({ viewId: "test:remote:box-a:session-1", url: "http://ao-preview.localhost/", preview: true }));
	await waitFor(() => expect(useUiStore.getState().inspectorSessions[sessionUiKey("session-1", "box-a")]).toMatchObject({ view: "browser:t1", isOpen: true, browserUnseen: false }));
	expect(useUiStore.getState().inspectorSessions["session-1"]).toBeUndefined();
	await waitFor(() => expect(resolvePreview).toHaveBeenCalledWith("box-a", "session-1", "http://127.0.0.1:4600/"));
	await waitFor(() => expect(screen.getByRole("textbox", { name: "Browser URL" })).toHaveValue("ao-preview.localhost"));
	await waitFor(() => expect(screen.getByRole("tab", { name: "QA preview", selected: true })).toBeVisible());
	await userEvent.click(screen.getByRole("button", { name: "Maximize" }));
	expect(screen.getByTestId("browser-popout-topbar")).toBeInTheDocument();
	await userEvent.click(within(document.querySelector(".browser-popout-overlay") as HTMLElement).getByRole("button", { name: "Return to panel" }));
	expect(screen.queryByTestId("browser-popout-topbar")).not.toBeInTheDocument();
	expect(sessionReads).toBe(3);
	onTabsState.mockRestore();
	ensure.mockRestore();
	navigate.mockRestore();
	resolvePreview.mockRestore();
});

it("opens a TUI host file in a shared center tab and renames on that host", async () => {
	const requests: Array<{ url: string; method: string }> = [];
	let title = "Worker";
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		requests.push({ url: request.url, method: request.method });
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions") && request.method === "GET") return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", displayName: title, harness: "codex", status: "working", mode: "tui", terminalHandleId: "terminal-1", prs: [] }] });
		if (path.endsWith("/sessions/session-1") && request.method === "PATCH") {
			title = (await request.json() as { displayName: string }).displayName;
			return Response.json({});
		}
		if (path.endsWith("/workspace/manifest")) return Response.json({ sessionId: "session-1", workspaceVersion: "version-1", files: [{ path: "app/page.tsx", status: "modified", additions: 1, deletions: 1, size: 6, binary: false }], sections: { committed: [], staged: [], unstaged: [{ path: "app/page.tsx", status: "modified", additions: 1, deletions: 1, size: 6, binary: false }], untracked: [] }, commits: [], summary: { additions: 1, deletions: 1, files: 1 }, truncated: false });
		if (path.endsWith("/workspace/history")) return Response.json({ sessionId: "session-1", commits: [] });
		if (path.endsWith("/workspace/diffs")) return Response.json({ sessionId: "session-1", workspaceVersion: "version-1", groups: [{ repository: "", patch: "diff --git a/app/page.tsx b/app/page.tsx\n--- a/app/page.tsx\n+++ b/app/page.tsx\n@@ -1 +1 @@\n-old\n+new\n", truncated: false, includedPaths: ["app/page.tsx"], deferred: [] }] });
		if (path.endsWith("/workspace/file")) return Response.json({ path: "app/page.tsx", diff: "@@ -1 +1 @@\n-old\n+new", content: "new", binary: false, contentTruncated: false, diffTruncated: false });
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(workspaceQueryKey, []);
	renderRemoteSession(queryClient);
	expect(await screen.findByTestId("remote-terminal-base")).toHaveTextContent("http://127.0.0.1:4000");
	await userEvent.click(screen.getByRole("button", { name: "Open inspector panel" }));
	await userEvent.click(await screen.findByTestId("inspector-add-tab"));
	await userEvent.click(await screen.findByTestId("inspector-launcher-item-files"));
	await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
	await userEvent.click(await screen.findByRole("menuitem", { name: "Open full file" }));
	expect(screen.getByRole("tab", { name: "page.tsx" })).toHaveAttribute("aria-selected", "true");
	expect(screen.getByTestId("session-file-workspace")).toBeInTheDocument();
	await userEvent.click(screen.getByRole("tab", { name: /Worker · Codex/ }));
	expect(screen.getByTestId("session-file-workspace").closest("[inert]")).not.toBeNull();
	expect(screen.getByTestId("remote-terminal-base")).toBeVisible();
	await userEvent.dblClick(screen.getByRole("tab", { name: /Worker · Codex/ }));
	const rename = screen.getByRole("textbox", { name: /Rename/ });
	await userEvent.clear(rename);
	await userEvent.type(rename, "Remote worker");
	fireEvent.blur(rename);
	await waitFor(() => expect(requests).toContainEqual({ url: "http://127.0.0.1:4000/api/v1/sessions/session-1", method: "PATCH" }));
	expect(localReadsBesidesDictation()).toEqual([]);
});

it("loads older remote history once while refreshing only the latest page", async () => {
	const conversationReads: URL[] = [];
	let latestReads = 0;
	localGet.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const url = new URL(request.url);
		let body: unknown;
		if (url.pathname.endsWith("/projects")) body = { projects: [{ id: "project-1", name: "Remote", path: "/remote" }] };
		else if (url.pathname.endsWith("/sessions") && url.searchParams.get("kind") === "subagent") body = { sessions: [] };
		else if (url.pathname.endsWith("/sessions")) body = { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] };
		else if (url.pathname.endsWith("/conversation")) {
			conversationReads.push(url);
			if (url.searchParams.has("beforeSequence")) {
				body = conversationBody({ latestSequence: 200, oldestSequence: 1, hasMoreBefore: false,
					messages: [{ id: "older", role: "assistant", text: "Earlier work", sequence: 200 }] });
			} else {
				latestReads++;
				body = conversationBody({ latestSequence: 400 + latestReads, oldestSequence: 200 + latestReads, hasMoreBefore: true,
					messages: [
						...(latestReads === 1 ? [{ id: "edge", role: "assistant", text: "Sliding window edge", sequence: 201 }] : []),
						{ id: "latest", role: "assistant", text: `Latest update ${latestReads}`, sequence: 400 + latestReads },
					] });
			}
		} else throw new Error(`Unexpected request ${request.url}`);
		return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderRemoteSession(queryClient);
	await screen.findByText("Latest update 1");
	fireEvent.click(screen.getByRole("button", { name: "Load earlier messages" }));
	await screen.findByText("Earlier work");
	expect(conversationReads.map((url) => url.searchParams.get("beforeSequence"))).toContain("201");
	// A remote chat reads a small live page, larger older pages, and cut tool output.
	expect(conversationReads.map((url) => url.searchParams.get("limit"))).toEqual(["30", "100"]);
	expect(conversationReads.every((url) => url.searchParams.get("outputLimit") === "512")).toBe(true);
	// What the event stream does for each conversation event of an open chat.
	act(() => refreshRemoteConversationOnce(queryClient, "session-1", "box-a"));
	await screen.findByText("Latest update 2", {}, { timeout: 4_000 });
	expect(screen.getByText("Sliding window edge")).toBeInTheDocument();
	expect(screen.getByText("Earlier work")).toBeInTheDocument();
	expect(conversationReads.filter((url) => url.searchParams.has("beforeSequence"))).toHaveLength(1);
	expect(localReadsBesidesDictation()).toEqual([]);
});

it("keeps accepted remote sends accepted when the follow-up read fails", async () => {
	let conversationReads = 0;
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] });
		if (path.endsWith("/conversation")) {
			conversationReads++;
			return conversationReads === 1
				? Response.json(conversationBody({ messages: [{ id: "first", role: "assistant", text: "Still here", sequence: 1 }] }))
				: Response.json({ code: "UNAVAILABLE", message: "Connection lost" }, { status: 503 });
		}
		if (path.endsWith("/conversation/messages")) return Response.json({ state: "accepted", turnId: "turn-2" }, { status: 202 });
		throw new Error(`Unexpected request ${request.url}`);
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderRemoteSession(queryClient);
	await screen.findByText("Still here");
	await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Continue");
	fireEvent.click(screen.getByRole("button", { name: "Send message" }));
	expect(await screen.findByText("Could not load this remote conversation.")).toHaveAttribute("role", "alert");
	expect(screen.getByText("Still here")).toBeInTheDocument();
	expect(screen.queryByText(/delivery wasn’t confirmed/)).not.toBeInTheDocument();
});

it("reattaches a terminal when the same host gets a new proxy connection", async () => {
	remoteConnect.mockReset()
		.mockResolvedValueOnce({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000/old" })
		.mockResolvedValueOnce({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4001/new" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const body = request.url.endsWith("/projects")
			? { projects: [{ id: "project-1", name: "Remote", path: "/remote" }] }
			: { sessions: [{ id: "session-1", projectId: "project-1", displayName: "Worker", harness: "codex", status: "working", mode: "tui", terminalHandleId: "terminal-1", prs: [] }] };
		return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderRemoteSession(queryClient);
	expect(await screen.findByTestId("remote-terminal-base")).toHaveTextContent("http://127.0.0.1:4000/old");
	await act(async () => { await connectHost("http://box-a:3001"); });
	await waitFor(() => expect(screen.getByTestId("remote-terminal-base")).toHaveTextContent("http://127.0.0.1:4001/new"));
});

it.each([
	["its response is lost", () => Promise.reject(new TypeError("response lost after acceptance")), "response lost after acceptance"],
	["the host is unreachable", async () => Response.json({ error: "unavailable", code: "UPSTREAM_UNAVAILABLE", message: "The host could not be reached" }, { status: 502 }), "The host could not be reached"],
] as const)("keeps a Chat send as Not sent without the raw error when %s, and Retry reuses its delivery ID", async (_case, lose, raw) => {
	const deliveryIds: string[] = [];
	const posts: string[] = [];
	localGet.mockReset();
	localPost.mockReset();
	let boxAConnections = 0;
	remoteConnect.mockImplementation(async (url: string) => url.includes("box-b")
		? { hostId: "box-b", label: "Box B", url, base: "http://127.0.0.1:4001" }
		: { hostId: "box-a", label: "Box A", url, base: boxAConnections++ === 0 ? "http://127.0.0.1:4000" : "http://127.0.0.1:4002" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		let body: unknown;
		let status = 200;
		if (request.url.endsWith("/projects")) body = { projects: [{ id: "project-1", name: "Remote", path: "/remote" }] };
		else if (request.url.endsWith("/sessions")) body = { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] };
		else if (new URL(request.url).pathname.endsWith("/conversation")) body = conversationBody();
		else if (new URL(request.url).pathname.endsWith("/conversation/messages")) {
			posts.push(request.url);
			deliveryIds.push((await request.json() as { clientMessageId: string }).clientMessageId);
			if (deliveryIds.length === 1) return lose();
			status = 202;
			body = { state: "accepted", turnId: "turn-1" };
		} else throw new Error(`Unexpected request ${request.url}`);
		return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	}));
	await connectHost("http://box-a:3001");
	await connectHost("http://box-b:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderRemoteSession(queryClient);
	const message = await screen.findByRole("combobox", { name: "Message the agent" });
	await typeInLexicalEditor(message, "Continue the task");
	await userEvent.click(screen.getByRole("button", { name: "Send message" }));
	// The lost send waits beside the box with its delivery ID.
	await screen.findByTestId("unsent-message-strip");
	expect(screen.queryByText(raw)).not.toBeInTheDocument();
	await act(async () => { await disconnectHost("box-a"); });
	expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
	expect(screen.queryByText(raw)).not.toBeInTheDocument();
	await act(async () => { await connectHost("http://box-a:3001"); });
	await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled());
	await userEvent.click(screen.getByRole("button", { name: "Retry" }));
	await waitFor(() => expect(deliveryIds).toHaveLength(2));
	expect(deliveryIds[1]).toBe(deliveryIds[0]);
	expect(posts).toEqual([
		"http://127.0.0.1:4000/api/v1/sessions/session-1/conversation/messages",
		"http://127.0.0.1:4002/api/v1/sessions/session-1/conversation/messages",
	]);
	expect(localReadsBesidesDictation()).toEqual([]);
	expect(localPost).not.toHaveBeenCalled();
});

it("refreshes a remote approval after an already-answered 409", async () => {
	const decisions: Array<{ url: string; decisionId: string }> = [];
	let conversationReads = 0;
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		let body: unknown;
		if (request.url.endsWith("/projects")) body = { projects: [{ id: "project-1", name: "Remote", path: "/remote" }] };
		else if (request.url.endsWith("/sessions")) body = { sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] };
		else if (new URL(request.url).pathname.endsWith("/conversation")) {
			conversationReads++;
			body = conversationBody({ controller: "busy", turns: [{ id: "turn-1", state: "running", requestedAt: "2026-09-28T00:00:00Z" }], activities: conversationReads === 1 ? [{
				kind: "activity", id: "approval-1", turnId: "turn-1", sequence: 1, revision: 1,
				activityKind: "approval", status: "pending", summary: "Run command", requestId: "acp:host:1",
				detail: { command: "npm test", decisions: [{ id: "allow-once", label: "Allow once", kind: "allow_once" }] },
				createdAt: "2026-09-28T00:00:00Z",
			}] : [] });
		} else if (request.url.endsWith("/resolve")) {
			decisions.push({ url: request.url, decisionId: (await request.json() as { decisionId: string }).decisionId });
			return new Response(JSON.stringify({ code: "CHAT_REQUEST_NOT_PENDING", message: "already answered" }), {
				status: 409, headers: { "content-type": "application/json" },
			});
		} else throw new Error(`Unexpected request ${request.url}`);
		return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderRemoteSession(queryClient);
	const approval = await screen.findByRole("group", { name: "Do you want to run this command?" });
	expect(screen.queryByRole("combobox", { name: "Message the agent" })).not.toBeInTheDocument();
	fireEvent.click(within(approval).getByRole("button", { name: /Allow once/ }));
	await waitFor(() => expect(decisions).toEqual([{
		url: "http://127.0.0.1:4000/api/v1/sessions/session-1/conversation/approvals/acp%3Ahost%3A1/resolve",
		decisionId: "allow-once",
	}]));
	await waitFor(() => expect(screen.queryByRole("group", { name: "Do you want to run this command?" })).not.toBeInTheDocument());
	expect(localPost).not.toHaveBeenCalled();
	expect(localReadsBesidesDictation()).toEqual([]);
});

it("retries reviewer Chat on Box B with the same delivery ID", async () => {
	HTMLElement.prototype.scrollTo = vi.fn();
	localGet.mockReset();
	localPost.mockReset();
	let boxBConnections = 0;
	remoteConnect.mockImplementation(async (url: string) => url.includes("box-b")
		? { hostId: "box-b", label: "Box B", url, base: boxBConnections++ === 0 ? "http://127.0.0.1:4001" : "http://127.0.0.1:4002" }
		: { hostId: "box-a", label: "Box A", url, base: "http://127.0.0.1:4000" });
	const posts: string[] = [];
	const deliveryIds: string[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Todo", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [{ url: "https://github.com/acme/todo/pull/7", number: 7, state: "open", ci: "passing", review: "none", mergeability: "mergeable", reviewComments: false, updatedAt: "2026-09-28T00:00:00Z" }] }] });
		if (path.endsWith("/sessions/session-1/reviews")) return Response.json({ reviewerHandleId: "", reviewerSurface: { mode: "chat", reviewId: "review-1", harness: "codex" }, reviews: [], runs: [] });
		if (path.endsWith("/reviews/review-1/conversation")) return Response.json(conversationBody({ sessionId: "review-1", messages: [{ id: "msg-review", role: "assistant", text: `Review on port ${new URL(request.url).port}`, sequence: 1 }] }));
		if (path.endsWith("/reviews/review-1/conversation/messages")) {
			posts.push(request.url);
			deliveryIds.push((await request.json() as { clientMessageId: string }).clientMessageId);
			if (deliveryIds.length === 1) throw new TypeError("response lost after acceptance");
			return Response.json({ state: "accepted", turnId: "review-turn" }, { status: 202 });
		}
		if (path.endsWith("/sessions/session-1/conversation")) return Response.json(conversationBody());
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	await connectHost("http://box-b:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	queryClient.setQueryData(reviewerConversationQueryKey("review-1"), "local-sentinel");
	queryClient.setQueryData(reviewerConversationQueryKey("review-1", "box-a"), "box-a-sentinel");
	renderRemoteSession(queryClient, "box-b");
	await userEvent.click(await screen.findByRole("tab", { name: "Reviewer" }));
	expect(await screen.findByText("Review on port 4001")).toBeInTheDocument();
	await typeInLexicalEditor(screen.getByRole("combobox", { name: "Message the agent" }), "Review this change");
	await userEvent.click(screen.getByRole("button", { name: "Send message" }));
	// The lost send waits beside the box with its delivery ID.
	await screen.findByTestId("unsent-message-strip");
	await act(async () => { await disconnectHost("box-b"); });
	expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
	await act(async () => { await connectHost("http://box-b:3001"); });
	await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled());
	await userEvent.click(screen.getByRole("button", { name: "Retry" }));
	await waitFor(() => expect(deliveryIds).toHaveLength(2));
	expect(deliveryIds[1]).toBe(deliveryIds[0]);
	expect(posts).toEqual([
		"http://127.0.0.1:4001/api/v1/reviews/review-1/conversation/messages",
		"http://127.0.0.1:4002/api/v1/reviews/review-1/conversation/messages",
	]);
	expect(queryClient.getQueryData(reviewerConversationQueryKey("review-1"))).toBe("local-sentinel");
	expect(queryClient.getQueryData(reviewerConversationQueryKey("review-1", "box-a"))).toBe("box-a-sentinel");
	expect(queryClient.getQueryData(reviewerConversationQueryKey("review-1", "box-b"))).toBeDefined();
	expect(localReadsBesidesDictation()).toEqual([]);
	expect(localPost).not.toHaveBeenCalled();
});

it("does not read reviewer models while the host is away", async () => {
	HTMLElement.prototype.scrollTo = vi.fn();
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Todo", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [{ url: "https://github.com/acme/todo/pull/7", number: 7, state: "open", ci: "passing", review: "none", mergeability: "mergeable", reviewComments: false, updatedAt: "2026-09-28T00:00:00Z" }] }] });
		if (path.endsWith("/sessions/session-1/reviews")) return Response.json({ reviewerHandleId: "", reviewerSurface: { mode: "chat", reviewId: "review-1", harness: "codex" }, reviews: [], runs: [] });
		if (path.endsWith("/reviews/review-1/conversation")) return Response.json(conversationBody({ sessionId: "review-1", messages: [{ id: "msg-review", role: "assistant", text: "Review ready", sequence: 1 }] }));
		if (path.endsWith("/reviews/review-1/conversation/models")) return Response.json({ models: [{ id: "gpt-5", displayName: "GPT-5", efforts: ["high"] }] });
		if (path.endsWith("/sessions/session-1/conversation")) return Response.json(conversationBody());
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderRemoteSession(queryClient);
	await userEvent.click(await screen.findByRole("tab", { name: "Reviewer" }));
	expect(await screen.findByText("Review ready")).toBeInTheDocument();
	const modelsKey = [...reviewerConversationQueryKey("review-1", "box-a"), "models"];
	await waitFor(() => expect(queryClient.getQueryData(modelsKey)).toBeDefined());
	await act(async () => { await disconnectHost("box-a"); });
	expect(await screen.findByTestId("host-offline")).toBeInTheDocument();
	// The cached catalog going stale (or the tab opening again) reads it once more.
	await act(async () => {
		await queryClient.refetchQueries({ queryKey: modelsKey });
		await new Promise((resolve) => setTimeout(resolve, 20));
	});
	expect(screen.queryByText(/is not connected/)).not.toBeInTheDocument();
});

it("adds the remote reviewer Chat tab without switching to it when a review is triggered", async () => {
	HTMLElement.prototype.scrollTo = vi.fn();
	remoteConnect.mockResolvedValue({ hostId: "box-b", label: "Box B", url: "http://box-b:3001", base: "http://127.0.0.1:4001" });
	const prUrl = "https://github.com/acme/todo/pull/7";
	let reviews = { reviewerHandleId: "", reviews: [{ prNumber: 7, prUrl, status: "needs_review", targetSha: "head", title: "PR 7" }], runs: [] } as Record<string, unknown>;
	const mutations: string[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Todo", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "opencode", status: "working", mode: "chat", prs: [{ url: prUrl, number: 7, state: "open", ci: "passing", review: "none", mergeability: "mergeable", reviewComments: false, updatedAt: "2026-09-28T00:00:00Z" }] }] });
		if (path.endsWith("/sessions/session-1/reviews") && request.method === "GET") return Response.json(reviews);
		if (path.endsWith("/sessions/session-1/reviews/trigger")) {
			mutations.push(request.url);
			reviews = {
				reviewerHandleId: "", reviewerSurface: { mode: "chat", reviewId: "review-1", harness: "opencode" }, runs: [],
				reviews: [{ prNumber: 7, prUrl, status: "running", targetSha: "head", title: "PR 7", latestRun: { id: "run-1", reviewId: "review-1", sessionId: "session-1", prUrl, targetSha: "head", harness: "opencode", status: "running", createdAt: "2026-09-28T00:00:00Z", triggerSource: "manual", autoInjectReview: true, githubReviewId: "", body: "", verdict: "" } }],
			};
			return Response.json(reviews, { status: 201 });
		}
		if (path.endsWith("/projects/project-1")) return Response.json({ project: { config: { reviewers: [{ harness: "opencode" }] } } });
		if (path.endsWith("/agents/readiness") || path.endsWith("/agents/readiness/ensure")) return Response.json({ agents: [agentReadiness("opencode")] });
		if (path.endsWith("/reviews/review-1/conversation")) return Response.json(conversationBody({ sessionId: "review-1", messages: [{ id: "review-msg", role: "assistant", text: "Reviewer is on Box B", sequence: 1 }] }));
		if (path.endsWith("/sessions/session-1/conversation")) return Response.json(conversationBody());
		return Response.json({});
	}));
	await connectHost("http://box-b:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	renderRemoteSession(queryClient, "box-b");
	await userEvent.click(await screen.findByRole("button", { name: "Open inspector panel" }));
	await userEvent.click(await screen.findByTestId("inspector-add-tab"));
	await userEvent.click(await screen.findByTestId("inspector-launcher-item-reviews"));
	await userEvent.click(await screen.findByRole("button", { name: "Review now" }));
	const reviewerTab = await screen.findByRole("tab", { name: "Reviewer" });
	expect(mutations).toEqual(["http://127.0.0.1:4001/api/v1/sessions/session-1/reviews/trigger"]);
	expect(reviewerTab).toHaveAttribute("aria-selected", "false");
	await userEvent.click(reviewerTab);
	expect(await screen.findByText("Reviewer is on Box B")).toBeInTheDocument();
	expect(screen.getByRole("tab", { name: "Reviewer" })).toHaveAttribute("aria-selected", "true");
});

it("opens a TUI reviewer terminal through Box B's mux handle", async () => {
	HTMLElement.prototype.scrollTo = vi.fn();
	remoteConnect.mockResolvedValue({ hostId: "box-b", label: "Box B", url: "http://box-b:3001", base: "http://127.0.0.1:4001" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Todo", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "tui", terminalHandleId: "worker-handle", prs: [{ url: "https://github.com/acme/todo/pull/7", number: 7, state: "open" }] }] });
		if (path.endsWith("/sessions/session-1/reviews")) return Response.json({ reviewerHandleId: "reviewer-handle", reviewerHarness: "codex", reviews: [], runs: [] });
		return Response.json({});
	}));
	await connectHost("http://box-b:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderRemoteSession(queryClient, "box-b");
	await userEvent.click(await screen.findByRole("tab", { name: "Reviewer" }));
	expect(screen.getByTestId("remote-terminal-base")).toHaveAttribute("data-terminal-handle", "reviewer-handle");
	expect(screen.getByTestId("remote-terminal-base")).toHaveTextContent("http://127.0.0.1:4001");
	await userEvent.click(screen.getByRole("tab", { name: /session-1/ }));
	expect(screen.getByTestId("remote-terminal-base")).toHaveAttribute("data-terminal-handle", "worker-handle");
});

it("opens a shell tab on Box B without attaching a local or Box A terminal", async () => {
	HTMLElement.prototype.scrollTo = vi.fn();
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-b", label: "Box B", url: "http://box-b:3001", base: "http://127.0.0.1:4001" });
	const shellPosts: string[] = [];
	const openedShell = { handleId: "shared-handle", projectId: "project-1", sessionId: "session-1", title: "Terminal 1", workingDir: "/remote", createdAt: "2026-09-28T00:00:00Z" };
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Todo", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "opencode", status: "working", mode: "chat", prs: [] }] });
		if (path.endsWith("/sessions/session-1/conversation")) return Response.json(conversationBody({ harness: "opencode" }));
		if (path.endsWith("/shell-terminals") && request.method === "GET") return Response.json({ shellTerminals: shellPosts.length ? [openedShell] : [] });
		if (path.endsWith("/shell-terminals") && request.method === "POST") {
			shellPosts.push(request.url);
			return Response.json({ shellTerminal: openedShell }, { status: 201 });
		}
		return Response.json({});
	}));
	await connectHost("http://box-b:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	queryClient.setQueryData(shellTerminalsQueryKey, "local-sentinel");
	queryClient.setQueryData(shellTerminalsQueryKeyForHost("box-a"), "box-a-sentinel");
	queryClient.setQueryData(workspaceQueryKey, []);
	renderRemoteSession(queryClient, "box-b");
	await userEvent.click(await screen.findByRole("button", { name: "New tab" }));
	await userEvent.click(await screen.findByRole("menuitem", { name: "New terminal" }));
	await waitFor(() => expect(shellPosts).toEqual(["http://127.0.0.1:4001/api/v1/shell-terminals"]));
	const shellPane = await screen.findByTestId("chat-shell-terminal");
	expect(within(shellPane).getByTestId("remote-terminal-base")).toHaveAttribute("data-host-id", "box-b");
	expect(within(shellPane).getByTestId("remote-terminal-base")).toHaveAttribute("data-terminal-handle", "shared-handle");
	expect(queryClient.getQueryData(shellTerminalsQueryKey)).toBe("local-sentinel");
	expect(queryClient.getQueryData(shellTerminalsQueryKeyForHost("box-a"))).toBe("box-a-sentinel");
	expect(localReadsBesidesDictation()).toEqual([]);
	expect(localPost).not.toHaveBeenCalled();
});

it("switches a remote Terminal session through its host and leaves the terminal for Chat at once", async () => {
	localGet.mockReset();
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const posts: Array<{ url: string; body: unknown }> = [];
	let transitionStatus: Record<string, unknown> = { supported: true, targetMode: "chat" };
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "idle", mode: "tui", terminalHandleId: "worker-terminal", prs: [] }] });
		if (path.endsWith("/settings")) return Response.json({ chatHarnesses: ["codex"] });
		if (path.endsWith("/interface-transition") && request.method === "GET") return Response.json(transitionStatus);
		if (path.endsWith("/interface-transition") && request.method === "POST") {
			posts.push({ url: request.url, body: await request.json() });
			const transition = { id: "transition-a", sessionId: "session-1", sourceMode: "tui", targetMode: "chat", policy: "drain", historyPolicy: "strict", phase: "requested", createdAt: "2026-09-28T00:00:00Z", updatedAt: "2026-09-28T00:00:00Z" };
			transitionStatus = { supported: true, targetMode: "chat", transition };
			return Response.json({ transition }, { status: 202 });
		}
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	renderRemoteSession(queryClient);
	const terminal = await screen.findByTestId("remote-terminal-base");
	expect(terminal).toHaveAttribute("data-input-disabled", "false");
	await userEvent.click(await screen.findByRole("button", { name: "Session actions" }));
	await userEvent.click(await screen.findByRole("menuitem", { name: "Switch to chat UI" }));
	await waitFor(() => expect(posts).toEqual([{ url: "http://127.0.0.1:4000/api/v1/sessions/session-1/interface-transition", body: { targetMode: "chat", policy: "drain", historyPolicy: "strict" } }]));
	await waitFor(() => expect(terminal).not.toBeInTheDocument());
	expect(await screen.findByRole("combobox", { name: "Message the agent" })).toBeInTheDocument();
	expect(localReadsBesidesDictation()).toEqual([]);
	expect(localPost).not.toHaveBeenCalled();
});

it("requires remote Chat draft confirmation before posting an interface switch", async () => {
	localPost.mockReset();
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	const posts: string[] = [];
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const request = input instanceof Request ? input : new Request(input);
		const path = new URL(request.url).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "codex", status: "working", mode: "chat", prs: [] }] });
		if (path.endsWith("/settings")) return Response.json({ chatHarnesses: ["codex"] });
		if (path.endsWith("/interface-transition") && request.method === "GET") return Response.json({ supported: true, targetMode: "tui" });
		if (path.endsWith("/interface-transition") && request.method === "POST") {
			posts.push(request.url);
			return Response.json({ transition: { id: "transition-a", sessionId: "session-1", sourceMode: "chat", targetMode: "tui", policy: "drain", historyPolicy: "strict", phase: "requested", createdAt: "2026-09-28T00:00:00Z", updatedAt: "2026-09-28T00:00:00Z" } }, { status: 202 });
		}
		if (path.endsWith("/conversation")) return Response.json(conversationBody());
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	renderRemoteSession(new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } }));
	await screen.findByRole("combobox", { name: "Message the agent" });
	act(() => setChatDraftBoundary(sessionUiKey("session-1", "box-a"), "queued-edit", "persistence-failed"));
	await userEvent.click(await screen.findByRole("button", { name: "Session actions" }));
	await userEvent.click(await screen.findByRole("menuitem", { name: "Switch to terminal UI" }));
	await userEvent.click(await screen.findByRole("button", { name: /^Finish work, then switch/ }));
	const confirm = await screen.findByRole("dialog", { name: "Discard unsafe Chat draft state?" });
	expect(posts).toEqual([]);
	await userEvent.click(within(confirm).getByRole("button", { name: "Leave chat" }));
	await waitFor(() => expect(posts).toEqual(["http://127.0.0.1:4000/api/v1/sessions/session-1/interface-transition"]));
	expect(localPost).not.toHaveBeenCalled();
});

it("hides Chat switching for a remote harness outside that host's Chat list", async () => {
	remoteConnect.mockResolvedValue({ hostId: "box-a", label: "Box A", url: "http://box-a:3001", base: "http://127.0.0.1:4000" });
	vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
		const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
		if (path.endsWith("/projects")) return Response.json({ projects: [{ id: "project-1", name: "Remote", path: "/remote" }] });
		if (path.endsWith("/sessions")) return Response.json({ sessions: [{ id: "session-1", projectId: "project-1", harness: "opencode", status: "idle", mode: "tui", prs: [] }] });
		if (path.endsWith("/settings")) return Response.json({ chatHarnesses: ["claude-code", "codex"] });
		if (path.endsWith("/interface-transition")) return Response.json({ supported: false, targetMode: "chat", reasonCode: "SESSION_TERMINATED" });
		return Response.json({});
	}));
	await connectHost("http://box-a:3001");
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	renderRemoteSession(queryClient);
	await screen.findByTestId("remote-terminal-base");
	await waitFor(() => expect(queryClient.getQueryData(["settings", "box-a"])).toMatchObject({ chatHarnesses: ["claude-code", "codex"] }));
	expect(screen.queryByRole("button", { name: "Switch to chat UI" })).not.toBeInTheDocument();
});
