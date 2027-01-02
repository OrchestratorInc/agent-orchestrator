import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { useNavigate } from "@tanstack/react-router";
import { act, cleanup, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { openNewTask } from "../lib/open-new-task";
import { useUiStore } from "../stores/ui-store";
import { CLOUD_PROJECT_KIND, CLOUD_STANDALONE_WORKSPACE_ID, STANDALONE_WORKSPACE_ID } from "../types/workspace";
import { CLOUD_CLASSIFY_WAIT_MS, NewTaskNavigator } from "./NewTaskNavigator";

const { navigateMock, route, dialog, cloudLists } = vi.hoisted(() => ({
	navigateMock: vi.fn(),
	route: { onNewChat: false, onHome: false, entry: "entry-1" },
	dialog: { props: undefined as { open: boolean; projectId?: string } | undefined },
	// The Cloud lists: answered, on their first read, or not started yet (as
	// right after start-up); and whether the person is signed in to Cloud.
	cloudLists: { state: "answered" as "answered" | "loading" | "notStarted", session: "authenticated" as "loading" | "authenticated" | "unauthenticated" },
}));

function cloudList<T>(data: T) {
	if (cloudLists.state === "answered") return { status: "success", isLoading: false, data };
	return { status: "pending", isLoading: cloudLists.state === "loading", data: undefined };
}

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => navigateMock,
	useRouter: () => ({ matchRoute: ({ to }: { to: string }) => (to === "/new" && route.onNewChat) || (to === "/" && route.onHome) }),
	useRouterState: ({ select }: { select: (state: { location: { state: { __TSR_key?: string } } }) => unknown }) =>
		select({ location: { state: { __TSR_key: route.entry } } }),
}));
vi.mock("../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: [
		{ id: "proj-1", kind: "single_repo", sessions: [] },
		{ id: "cloud-1", kind: CLOUD_PROJECT_KIND, sessions: [] },
	] }),
	useRemoteWorkspaces: () => ({ data: [] }),
	useCloudProjectsQuery: () => cloudList([
		{ id: "cloud-1", config: { sandboxProvider: "freestyle" } },
		{ id: "coder-1", config: { sandboxProvider: "coder" } },
		// A standalone agent's project on an organization that defaults to Coder.
		{ id: "agent-1", config: {}, standaloneAgent: true },
	]),
	useSharedCloudWorkspacesQuery: () => cloudList([
		{ id: "shared-1", kind: CLOUD_PROJECT_KIND, sessions: [], shared: { source: "link" } },
		{ id: "agent-shared", kind: CLOUD_PROJECT_KIND, sessions: [], shared: { source: "link" }, standaloneAgent: true },
	]),
	workspaceQueryKey: ["workspaces"],
	workspaceQueryKeyForHost: () => ["workspaces"],
}));
vi.mock("../lib/cloud-session", () => ({ useCloudSession: () => ({ status: cloudLists.session }) }));
vi.mock("../hooks/useCloudGate", () => ({ useCloudGate: () => ({ cloudEnabled: true, loading: false }) }));
vi.mock("../hooks/useCloudOrg", () => ({ useCloudOrg: () => ({ error: undefined }) }));
vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ defaultProvider: "freestyle", loaded: true }) }));
vi.mock("../lib/cloud-offering", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/cloud-offering")>()),
	projectSandboxProvider: (config: { sandboxProvider?: string } | undefined) => config?.sandboxProvider ?? "coder",
}));
vi.mock("./NewTaskDialog", () => ({
	NewTaskDialog: (props: { open: boolean; projectId?: string }) => {
		dialog.props = props;
		return null;
	},
}));

function renderNavigator(client = new QueryClient()) {
	const view = render(<QueryClientProvider client={client}><NewTaskNavigator /></QueryClientProvider>);
	return { rerender: () => view.rerender(<QueryClientProvider client={client}><NewTaskNavigator /></QueryClientProvider>) };
}

beforeEach(() => {
	navigateMock.mockReset();
	route.onNewChat = false;
	route.onHome = false;
	route.entry = "entry-1";
	dialog.props = undefined;
	cloudLists.state = "answered";
	cloudLists.session = "authenticated";
	useUiStore.setState({ newTaskRequest: null, provisioningProjectIds: new Set() });
});

describe("NewTaskNavigator", () => {
	it("opens the new chat page for each request, including a repeat for the same project", () => {
		renderNavigator();
		expect(navigateMock).not.toHaveBeenCalled();

		act(() => useUiStore.getState().requestNewTask("proj-1"));
		act(() => useUiStore.getState().requestNewTask("proj-1"));
		act(() => useUiStore.getState().requestNewTask("proj-2", "box-a"));
		act(() => useUiStore.getState().requestNewTask("cloud-1", "local"));
		act(() => useUiStore.getState().requestNewTask(STANDALONE_WORKSPACE_ID));

		expect(navigateMock.mock.calls.map(([target]) => target)).toEqual([
			{ to: "/new", search: { project: "proj-1", host: undefined }, replace: false },
			{ to: "/new", search: { project: "proj-1", host: undefined }, replace: false },
			{ to: "/new", search: { project: "proj-2", host: "box-a" }, replace: false },
			{ to: "/new", search: { project: "cloud-1", host: "local" }, replace: false },
			{ to: "/new", search: { project: undefined, host: undefined }, replace: false },
		]);
	});

	it("marks the page only for a report, so the next new chat is a normal one", () => {
		renderNavigator();
		act(() => useUiStore.getState().requestNewTask(STANDALONE_WORKSPACE_ID, undefined, { report: true }));
		act(() => useUiStore.getState().requestNewTask(STANDALONE_WORKSPACE_ID));
		expect(navigateMock.mock.calls.map(([target]) => target.search.report)).toEqual([true, undefined]);
	});

	it("replaces the new chat page rather than stacking another one", () => {
		route.onNewChat = true;
		renderNavigator();
		act(() => useUiStore.getState().requestNewTask("proj-1"));
		expect(navigateMock).toHaveBeenCalledWith({ to: "/new", search: { project: "proj-1", host: undefined }, replace: true });
	});

	it("tells an open new chat page to start fresh, since a request for the page it shows changes no URL", () => {
		route.onNewChat = true;
		renderNavigator();
		const before = useUiStore.getState().newChatResetNonce;
		act(() => useUiStore.getState().requestNewTask("proj-1"));
		expect(useUiStore.getState().newChatResetNonce).toBe(before + 1);
		// A Coder project keeps its dialog and leaves the page as it is.
		act(() => useUiStore.getState().requestNewTask("coder-1"));
		expect(useUiStore.getState().newChatResetNonce).toBe(before + 1);
	});

	it("from Home, lets a starting send go before leaving: resets Home, then opens /new once Home has handed it off", async () => {
		route.onHome = true;
		useUiStore.setState({ newChatSending: true });
		renderNavigator();
		const before = useUiStore.getState().newChatResetNonce;
		act(() => useUiStore.getState().requestNewTask("proj-1"));
		expect(useUiStore.getState().newChatResetNonce).toBe(before + 1);
		expect(navigateMock).not.toHaveBeenCalled();
		// Home detaches the send and remounts (newChatPageKey); only then is it left.
		await act(async () => { useUiStore.setState((state) => ({ newChatPageKey: state.newChatPageKey + 1 })); });
		expect(navigateMock).toHaveBeenCalledWith({ to: "/new", search: { project: "proj-1", host: undefined }, replace: false });
		// With nothing in flight, Home is left at once.
		navigateMock.mockReset();
		useUiStore.setState({ newChatSending: false });
		act(() => useUiStore.getState().requestNewTask("proj-2"));
		expect(navigateMock).toHaveBeenCalledOnce();
	});

	it("drops a Home hand-off overtaken by a newer request or by leaving the page", async () => {
		vi.useFakeTimers();
		try {
			route.onHome = true;
			useUiStore.setState({ newChatSending: true });
			const view = renderNavigator();
			act(() => useUiStore.getState().requestNewTask("proj-1"));
			// The person moves to another page before Home hands off.
			route.entry = "entry-2";
			view.rerender();
			await act(async () => { vi.advanceTimersByTime(5_000); });
			expect(navigateMock).not.toHaveBeenCalled();
			// A newer request replaces an older one still waiting: only the newer opens.
			act(() => useUiStore.getState().requestNewTask("proj-2"));
			act(() => useUiStore.getState().requestNewTask("proj-3"));
			await act(async () => { vi.advanceTimersByTime(5_000); });
			expect(navigateMock.mock.calls.map(([target]) => target.search.project)).toEqual(["proj-3"]);
		} finally {
			vi.useRealTimers();
			useUiStore.setState({ newChatSending: false });
		}
	});

	it("starts another Cloud standalone agent for a new task beside one, never a second session in it", () => {
		renderNavigator();
		act(() => useUiStore.getState().requestNewTask("agent-1"));
		expect(navigateMock).toHaveBeenCalledWith(expect.objectContaining({ to: "/new", search: { project: CLOUD_STANDALONE_WORKSPACE_ID, host: undefined } }));
		expect(dialog.props).toMatchObject({ open: false });
	});

	it("starts a new task beside a standalone agent shared with the person outside it, and in a shared project as before", () => {
		renderNavigator();
		act(() => useUiStore.getState().requestNewTask("agent-shared"));
		expect(navigateMock).toHaveBeenLastCalledWith(expect.objectContaining({ to: "/new", search: { project: undefined, host: undefined } }));
		act(() => useUiStore.getState().requestNewTask("shared-1"));
		expect(navigateMock).toHaveBeenLastCalledWith(expect.objectContaining({ to: "/new", search: { project: "shared-1", host: undefined } }));
	});

	it("waits for the Cloud lists' first read before placing a request, so it never opens a new task in a shared agent", () => {
		cloudLists.state = "loading";
		const view = renderNavigator();
		act(() => useUiStore.getState().requestNewTask("agent-shared"));
		expect(navigateMock).not.toHaveBeenCalled();
		// The Scratchpad needs no Cloud list.
		act(() => useUiStore.getState().requestNewTask(STANDALONE_WORKSPACE_ID));
		expect(navigateMock).toHaveBeenCalledTimes(1);
		act(() => useUiStore.getState().requestNewTask("agent-shared"));
		cloudLists.state = "answered";
		view.rerender();
		expect(navigateMock).toHaveBeenLastCalledWith(expect.objectContaining({ to: "/new", search: { project: undefined, host: undefined } }));
		expect(navigateMock).toHaveBeenCalledTimes(2);
	});

	it("waits right after start-up too, before the Cloud lists have started, then places the request", () => {
		cloudLists.state = "notStarted";
		const view = renderNavigator();
		act(() => useUiStore.getState().requestNewTask("agent-shared"));
		expect(navigateMock).not.toHaveBeenCalled();
		cloudLists.state = "loading";
		view.rerender();
		expect(navigateMock).not.toHaveBeenCalled();
		cloudLists.state = "answered";
		view.rerender();
		expect(navigateMock).toHaveBeenCalledTimes(1);
		expect(navigateMock).toHaveBeenLastCalledWith(expect.objectContaining({ to: "/new", search: { project: undefined, host: undefined } }));
	});

	it("places a request at once when Cloud lists will never answer (signed out), or for a local project", () => {
		cloudLists.state = "notStarted";
		cloudLists.session = "unauthenticated";
		renderNavigator();
		act(() => useUiStore.getState().requestNewTask("proj-1"));
		expect(navigateMock).toHaveBeenLastCalledWith(expect.objectContaining({ search: { project: "proj-1", host: undefined } }));
		cleanup();

		cloudLists.session = "authenticated";
		const client = new QueryClient();
		client.setQueryData(["workspaces"], [{ id: "proj-1", kind: "single_repo", sessions: [] }]);
		renderNavigator(client);
		act(() => useUiStore.getState().requestNewTask("proj-1"));
		expect(navigateMock).toHaveBeenCalledTimes(2);
	});

	it("lets a request go as it is once its wait for the Cloud lists runs out", () => {
		vi.useFakeTimers();
		try {
			cloudLists.state = "notStarted";
			renderNavigator();
			act(() => useUiStore.getState().requestNewTask("agent-shared"));
			expect(navigateMock).not.toHaveBeenCalled();
			act(() => vi.advanceTimersByTime(CLOUD_CLASSIFY_WAIT_MS));
			expect(navigateMock).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("opens the new chat page for cloud projects too", () => {
		renderNavigator();
		act(() => useUiStore.getState().requestNewTask("cloud-1"));
		expect(navigateMock).toHaveBeenCalledWith(expect.objectContaining({ to: "/new", search: { project: "cloud-1", host: undefined } }));
		expect(dialog.props).toMatchObject({ open: false });
	});

	it("keeps the New Task dialog for a Coder project", () => {
		renderNavigator();
		act(() => useUiStore.getState().requestNewTask("coder-1", undefined, { cloudProject: false }));
		expect(navigateMock).toHaveBeenCalledWith(expect.objectContaining({ to: "/new", search: expect.objectContaining({ project: "coder-1" }) }));
		navigateMock.mockClear();
		act(() => useUiStore.getState().requestNewTask("coder-1"));
		expect(navigateMock).not.toHaveBeenCalled();
		expect(dialog.props).toMatchObject({ open: true, projectId: "coder-1" });
	});

	it("puts the Coder dialog away when a navigation leaves its page, and opens it again on the next request", () => {
		const view = renderNavigator();
		act(() => useUiStore.getState().requestNewTask("coder-1"));
		expect(dialog.props).toMatchObject({ open: true });
		route.entry = "entry-2";
		view.rerender();
		expect(dialog.props).toMatchObject({ open: false });
		act(() => useUiStore.getState().requestNewTask("coder-1"));
		expect(dialog.props).toMatchObject({ open: true, projectId: "coder-1" });
	});

	it("cancels a pending Cloud request when openNewTask takes the local fast path", () => {
		vi.useFakeTimers();
		try {
			const view = renderNavigator();
			act(() => useUiStore.getState().requestNewTask("cloud-1"));
			expect(navigateMock).toHaveBeenCalledTimes(1);

			cloudLists.state = "loading";
			view.rerender();
			act(() => useUiStore.getState().requestNewTask("agent-1"));
			expect(navigateMock).toHaveBeenCalledTimes(1);
			expect(useUiStore.getState().newTaskRequest).toMatchObject({ projectId: "agent-1" });

			act(() =>
				openNewTask({
					projectId: STANDALONE_WORKSPACE_ID,
					navigate: navigateMock as unknown as ReturnType<typeof useNavigate>,
				}),
			);
			expect(useUiStore.getState().newTaskRequest).toBeNull();
			expect(navigateMock).toHaveBeenCalledTimes(2);
			expect(navigateMock).toHaveBeenLastCalledWith({
				to: "/new",
				search: { project: undefined, host: undefined, report: undefined },
				replace: false,
			});

			cloudLists.state = "answered";
			view.rerender();
			act(() => vi.advanceTimersByTime(CLOUD_CLASSIFY_WAIT_MS));
			expect(navigateMock).toHaveBeenCalledTimes(2);

			act(() => useUiStore.getState().requestNewTask("cloud-1"));
			expect(navigateMock).toHaveBeenCalledTimes(3);
			expect(navigateMock).toHaveBeenLastCalledWith(
				expect.objectContaining({ to: "/new", search: { project: "cloud-1", host: undefined } }),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not replay a request raised before it mounted", () => {
		act(() => useUiStore.getState().requestNewTask("proj-1"));
		renderNavigator();
		expect(navigateMock).not.toHaveBeenCalled();
	});
});
