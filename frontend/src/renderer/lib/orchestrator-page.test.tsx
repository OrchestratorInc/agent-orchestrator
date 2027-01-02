import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryHistory, createRootRouteWithContext, createRoute, createRouter, isRedirect, Outlet, RouterProvider, useBlocker } from "@tanstack/react-router";
import { act, render, screen, waitFor } from "@testing-library/react";
import { useEffect, useSyncExternalStore } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceSession, WorkspaceSummary } from "../types/workspace";

const live = vi.hoisted(() => ({
	version: 0,
	notify: new Set<() => void>(),
	settings: undefined as { orchestratorMode?: "v1" | "v2" } | undefined,
	loading: false,
	local: undefined as unknown,
	remote: undefined as unknown,
}));
/** Redraws a reader when a test changes `live`, as the query cache does. */
const useLive = vi.hoisted(() => () => {
	useSyncExternalStore((notify) => { live.notify.add(notify); return () => live.notify.delete(notify); }, () => live.version);
	return live;
});
const change = (next: Partial<typeof live>) => act(() => {
	Object.assign(live, next, { version: live.version + 1 });
	for (const notify of live.notify) notify();
});
vi.mock("../hooks/useSettings", async (original) => ({
	...(await original<typeof import("../hooks/useSettings")>()),
	useSettings: () => { const now = useLive(); return { settings: now.settings, isLoading: now.loading }; },
}));
vi.mock("../hooks/useWorkspaceQuery", async (original) => ({
	...(await original<typeof import("../hooks/useWorkspaceQuery")>()),
	useWorkspaceQuery: () => ({ data: useLive().local }),
	useRemoteHostWorkspacesQuery: () => ({ data: useLive().remote }),
}));
vi.mock("./session-view-chunk", () => ({ loadSessionView: async () => undefined }));
vi.mock("../components/SessionView", () => ({ SessionView: () => null }));

import { settingsQueryKey } from "../hooks/useSettings";
import { useOrchestratorPage } from "../hooks/useOrchestratorPage";
import { remoteWorkspaceQueryKey, workspaceQueryKey } from "../hooks/useWorkspaceQuery";
import { Route as hostProjectRoute } from "../routes/_shell.host.$hostId.project.$projectId_.session.$sessionId";
import { Route as hostRoute } from "../routes/_shell.host.$hostId.session.$sessionId";
import { Route as projectRoute } from "../routes/_shell.projects.$projectId_.sessions.$sessionId";
import { Route as sessionRoute } from "../routes/_shell.sessions.$sessionId";
import { useUiStore, type WorkspaceFileOpenRequest } from "../stores/ui-store";
import { orchestratorPageOf, redirectToOrchestratorPage } from "./orchestrator-page";

const identity = { name: "Ops", color: "blue", objective: "", setUp: true, nameSet: false };
const session = (id: string, over: Partial<WorkspaceSession> = {}) => ({ id, workspaceId: "ao", kind: "orchestrator", mode: "chat", status: "idle", createdAt: "2026-12-30T10:00:00Z", ...over }) as WorkspaceSession;
const project = (sessions: WorkspaceSession[], over: Partial<WorkspaceSummary> = {}) => ({ id: "ao", name: "ao", path: "/code/ao", identity, sessions, ...over }) as WorkspaceSummary;
const orch = session("ao-1");
const worker = session("ao-2", { kind: "worker" });
const page = { to: "/orchestrators/$orchestratorId", params: { orchestratorId: "ao" }, search: {} };
const place = { projectId: "ao", sessionId: "ao-1" };

describe("orchestratorPageOf", () => {
	it("names the V2 page of a local, self-hosted or Cloud orchestrator", () => {
		expect(orchestratorPageOf(place, [project([orch, worker])], "v2")).toEqual(page);
		expect(orchestratorPageOf({ sessionId: "ao-1" }, [project([orch])], "v2")).toEqual(page);
		expect(orchestratorPageOf({ ...place, hostId: "box" }, [project([orch], { hostId: "box" })], "v2")).toEqual({ ...page, search: { host: "box" } });
		expect(orchestratorPageOf(place, [project([orch], { kind: "cloud", cloudOrgId: "org" })], "v2")).toEqual(page);
	});

	it("follows a Cloud project's own mode while this computer is in V1", () => {
		expect(orchestratorPageOf(place, [project([orch], { kind: "cloud", cloudOrchestratorMode: "v2" })], "v1")).toEqual(page);
		expect(orchestratorPageOf(place, [project([orch], { kind: "cloud", cloudOrchestratorMode: "v1" })], "v1")).toBeUndefined();
	});

	it("leaves every other session on its own page", () => {
		const list = [project([orch, worker])];
		expect(orchestratorPageOf(place, list, "v1")).toBeUndefined();
		expect(orchestratorPageOf({ projectId: "ao", sessionId: "ao-2" }, list, "v2")).toBeUndefined();
		expect(orchestratorPageOf({ sessionId: "solo" }, list, "v2")).toBeUndefined();
		// An agent without Chat, and a daemon that predates V2, have no V2 page.
		expect(orchestratorPageOf(place, [project([orch], { identity: { ...identity, chatUnsupported: true } as never })], "v2")).toBeUndefined();
		expect(orchestratorPageOf(place, [project([orch], { identity: undefined })], "v2")).toBeUndefined();
	});

	it("keeps a link's own place when a local and a Cloud project share an id", () => {
		const list = [project([orch]), project([orch], { kind: "cloud" })];
		expect(orchestratorPageOf({ ...place, scope: "local" }, list, "v2")).toEqual(page);
		expect(orchestratorPageOf({ ...place, scope: "cloud" }, list, "v2")).toBeUndefined();
	});

	it("keeps an orchestrator that was replaced or ended readable: its V2 page may start another", () => {
		const ended = session("ao-1", { isTerminated: true });
		const next = session("ao-3", { createdAt: "2026-12-31T10:00:00Z" });
		expect(orchestratorPageOf(place, [project([ended, next])], "v2")).toBeUndefined();
		expect(orchestratorPageOf(place, [project([ended])], "v2")).toBeUndefined();
	});

	it("sends a guest only to the live Chat orchestrator their V2 page shows", () => {
		const guest = (sessions: WorkspaceSession[]) => [project(sessions, { kind: "cloud", shared: { wholeProject: true } as never, cloudOrchestratorMode: "v2" })];
		const terminal = session("ao-3", { mode: "tui", createdAt: "2026-12-31T10:00:00Z" });
		expect(orchestratorPageOf(place, guest([orch, terminal]), "v2")).toEqual(page);
		expect(orchestratorPageOf({ ...place, sessionId: "ao-3" }, guest([orch, terminal]), "v2")).toBeUndefined();
	});

	it("keeps a terminal opened with Open terminal until it is a chat", () => {
		const terminal = [project([session("ao-1", { mode: "tui" })])];
		expect(orchestratorPageOf({ ...place, terminal: true }, terminal, "v2")).toBeUndefined();
		expect(orchestratorPageOf(place, terminal, "v2")).toEqual(page);
		expect(orchestratorPageOf({ ...place, terminal: true }, [project([orch])], "v2")).toEqual(page);
	});
});

describe("session routes", () => {
	const guard = (route: { options: object }, params: object, mode: "v1" | "v2") => {
		const queryClient = new QueryClient();
		queryClient.setQueryData(settingsQueryKey, { orchestratorMode: mode });
		queryClient.setQueryData(workspaceQueryKey, [project([orch, worker])]);
		queryClient.setQueryData(remoteWorkspaceQueryKey("box"), [project([orch, worker], { hostId: "box" })]);
		try {
			(route.options as { beforeLoad?: (input: object) => void }).beforeLoad?.({ context: { queryClient }, params, location: { state: {} } });
		} catch (thrown) {
			if (isRedirect(thrown)) return thrown.options;
			throw thrown;
		}
		return undefined;
	};

	it.each([
		["a project's session", projectRoute, { projectId: "ao" }, {}],
		["a session without its project", sessionRoute, {}, {}],
		["a self-hosted project's session", hostProjectRoute, { hostId: "box", projectId: "ao" }, { host: "box" }],
		["a self-hosted session without its project", hostRoute, { hostId: "box" }, { host: "box" }],
	])("sends the orchestrator at %s to its V2 page", (_name, route, params, search) => {
		expect(guard(route, { ...params, sessionId: "ao-1" }, "v2")).toMatchObject({ ...page, search, replace: true });
		expect(guard(route, { ...params, sessionId: "ao-2" }, "v2")).toBeUndefined();
		expect(guard(route, { ...params, sessionId: "ao-1" }, "v1")).toBeUndefined();
	});
});

describe("moving between pages", () => {
	let queryClient: QueryClient;
	/** Set when the session page holds unsaved edits: asks whether to leave. */
	let edits: (() => Promise<boolean>) | undefined;

	/** Like SessionView, the page itself holds the prompt about its unsaved edits. */
	function SessionStandIn({ sessionId, heldFileRequest }: { sessionId: string; heldFileRequest?: WorkspaceFileOpenRequest | null }) {
		useBlocker({ disabled: !edits, enableBeforeUnload: false, shouldBlockFn: async () => !(await edits?.()) });
		const request = useUiStore((state) => state.workspaceFileOpenRequest);
		// Like SessionView, it takes a file request once its session is listed.
		const listed = (useLive().local as WorkspaceSummary[]).length > 0;
		useEffect(() => {
			if (request && listed && request !== heldFileRequest) useUiStore.getState().clearWorkspaceFileOpenRequest(request.nonce);
		}, [heldFileRequest, listed, request]);
		return <p>session page {sessionId}</p>;
	}

	/** The app's two routes with the real guard and hook around stand-in pages. */
	function start(initial: string) {
		const root = createRootRouteWithContext<{ queryClient: QueryClient }>()({ component: Outlet });
		const routes = [
			createRoute({ getParentRoute: () => root, path: "/artifacts", component: () => <p>artifacts</p> }),
			createRoute({ getParentRoute: () => root, path: "/orchestrators/$orchestratorId", component: () => <p>v2 page</p> }),
			createRoute({
				getParentRoute: () => root,
				path: "/projects/$projectId/sessions/$sessionId",
				beforeLoad: ({ params, location }) => redirectToOrchestratorPage(queryClient, params, location.state),
				component: function SessionPage() {
					const { projectId, sessionId } = routes[2].useParams() as { projectId: string; sessionId: string };
					const { hidden, heldFileRequest } = useOrchestratorPage({ projectId, sessionId });
					return hidden ? null : <SessionStandIn sessionId={sessionId} heldFileRequest={heldFileRequest} />;
				},
			}),
		];
		const router = createRouter({ routeTree: root.addChildren(routes), history: createMemoryHistory({ initialEntries: [initial] }), context: { queryClient } });
		render(<QueryClientProvider client={queryClient}><RouterProvider router={router as never} /></QueryClientProvider>);
		return router;
	}

	beforeEach(() => {
		edits = undefined;
		useUiStore.setState({ workspaceFileOpenRequest: null });
		queryClient = new QueryClient();
		queryClient.setQueryData(settingsQueryKey, { orchestratorMode: "v2" });
		queryClient.setQueryData(workspaceQueryKey, [project([orch, worker])]);
		live.settings = { orchestratorMode: "v2" };
		live.loading = false;
		live.local = [project([orch, worker])];
		live.remote = undefined;
		window.localStorage.clear();
	});

	it("opens the V2 page in the link's place, and goes back and forward past it", async () => {
		const router = start("/artifacts");
		await screen.findByText("artifacts");
		await act(() => router.navigate({ to: "/projects/ao/sessions/ao-1" } as never));
		await screen.findByText("v2 page");
		expect(router.history.length).toBe(2);
		act(() => router.history.back());
		await screen.findByText("artifacts");
		act(() => router.history.forward());
		await screen.findByText("v2 page");
		expect(router.state.location.pathname).toBe("/orchestrators/ao");
	});

	it("moves a directly opened link once a Cloud project is listed", async () => {
		queryClient.setQueryData(workspaceQueryKey, []);
		live.local = [];
		const router = start("/projects/ao/sessions/ao-1");
		await screen.findByText("session page ao-1");
		change({ local: [project([orch], { kind: "cloud", cloudOrchestratorMode: "v2" })] });
		await screen.findByText("v2 page");
		expect(router.history.length).toBe(1);
	});

	it("leaves a linked artifact for the V2 page when the session page was drawn first", async () => {
		queryClient.setQueryData(workspaceQueryKey, []);
		live.local = [];
		useUiStore.getState().requestWorkspaceFileOpen("ao-1", "demo.webm", undefined, "artifact");
		start("/projects/ao/sessions/ao-1");
		await screen.findByText("session page ao-1");
		change({ local: [project([orch])] });
		await screen.findByText("v2 page");
		expect(useUiStore.getState().workspaceFileOpenRequest).toMatchObject({ path: "demo.webm" });
	});

	it("opens files on a session page its user chose to stay on", async () => {
		queryClient.setQueryData(workspaceQueryKey, []);
		live.local = [];
		let asked = 0;
		edits = async () => { asked += 1; return false; };
		start("/projects/ao/sessions/ao-1");
		await screen.findByText("session page ao-1");
		change({ local: [project([orch])] });
		await waitFor(() => expect(asked).toBe(1));
		act(() => useUiStore.getState().requestWorkspaceFileOpen("ao-1", "demo.webm", undefined, "artifact"));
		expect(screen.getByText("session page ao-1")).toBeInTheDocument();
		expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
	});

	it("holds a restored link back until the settings are read", async () => {
		queryClient.removeQueries({ queryKey: settingsQueryKey });
		live.settings = undefined;
		live.loading = true;
		window.localStorage.setItem("ao.telemetry.orchestratorMode", "v2");
		const router = start("/projects/ao/sessions/ao-1");
		await waitFor(() => expect(router.state.status).toBe("idle"));
		expect(screen.queryByText("session page ao-1")).toBeNull();
		expect(router.state.location.pathname).toBe("/projects/ao/sessions/ao-1");
		change({ settings: { orchestratorMode: "v2" } });
		await screen.findByText("v2 page");
	});

	it("keeps Open terminal on the terminal and returns to the V2 page once it is a chat", async () => {
		const terminal = [project([session("ao-1", { mode: "tui" })])];
		queryClient.setQueryData(workspaceQueryKey, terminal);
		live.local = terminal;
		const router = start("/orchestrators/ao");
		await screen.findByText("v2 page");
		await act(() => router.navigate({ to: "/projects/ao/sessions/ao-1", state: { orchestratorTerminal: true } } as never));
		await screen.findByText("session page ao-1");
		change({ local: [project([orch])] });
		await screen.findByText("v2 page");
	});

	it("keeps a page with unsaved edits up until its own prompt lets it go", async () => {
		live.settings = { orchestratorMode: "v1" };
		queryClient.setQueryData(settingsQueryKey, { orchestratorMode: "v1" });
		const answers: ((leave: boolean) => void)[] = [];
		edits = () => new Promise((resolve) => answers.push(resolve));
		const router = start("/projects/ao/sessions/ao-1");
		await screen.findByText("session page ao-1");
		const turnOn = () => {
			queryClient.setQueryData(settingsQueryKey, { orchestratorMode: "v2" });
			change({ settings: { orchestratorMode: "v2" } });
		};
		turnOn();
		await waitFor(() => expect(answers).toHaveLength(1));
		expect(screen.getByText("session page ao-1")).toBeInTheDocument();
		await act(async () => answers[0](false));
		expect(screen.getByText("session page ao-1")).toBeInTheDocument();
		expect(router.state.location.pathname).toBe("/projects/ao/sessions/ao-1");
		change({ settings: { orchestratorMode: "v1" } });
		turnOn();
		await waitFor(() => expect(answers).toHaveLength(2));
		await act(async () => answers[1](true));
		await screen.findByText("v2 page");
	});

	it("leaves V1 and workers where they are", async () => {
		const router = start("/projects/ao/sessions/ao-2");
		await screen.findByText("session page ao-2");
		queryClient.setQueryData(settingsQueryKey, { orchestratorMode: "v1" });
		live.settings = { orchestratorMode: "v1" };
		await act(() => router.navigate({ to: "/projects/ao/sessions/ao-1" } as never));
		await screen.findByText("session page ao-1");
	});
});
