import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { memo, Profiler, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import type { WorkspaceSession } from "../types/workspace";
import { ForkableTurnContext, ForkSessionContext, ForkTextCopyNotice, LatestForkTurnContext, TurnForkButton, useForkSessionFromMenu } from "./SessionForkControls";
import { KeepRecentAlive } from "./KeepRecentAlive";
import { useSessionMenuEntries } from "./SessionContextMenuItems";
import { TooltipProvider } from "./ui/tooltip";
import { queryShown } from "../lib/dom-selectors";

const { getMock, postMock, navigateMock, remote, cloud } = vi.hoisted(() => ({
	getMock: vi.fn(),
	postMock: vi.fn(),
	navigateMock: vi.fn(),
	// A Cloud control plane: what it offers and its fork calls.
	cloud: { features: ["session-fork"], client: { getSessionForkOptions: vi.fn(), forkSession: vi.fn() } },
	// The remote "flaky" host, which a test connects and disconnects.
	remote: { online: false, listeners: new Set<() => void>(), host: { hostId: "flaky", label: "flaky", url: "https://flaky", base: "https://flaky/api" } },
}));

vi.mock("../lib/host-clients", async (importOriginal) => ({
	...(await importOriginal<typeof import("../lib/host-clients")>()),
	clientForSessionHost: (hostId?: string) => {
		// As the real helper does for a remote host that has disconnected.
		if (hostId === "gone" || (hostId === "flaky" && !remote.online)) throw new Error(`host ${hostId} is not connected`);
		return { GET: getMock, POST: postMock };
	},
	connectedHost: (hostId: string) => (hostId === "flaky" && remote.online ? remote.host : undefined),
	subscribeConnectedHosts: (listener: () => void) => {
		remote.listeners.add(listener);
		return () => remote.listeners.delete(listener);
	},
}));
vi.mock("../hooks/useCloudCp", () => ({
	useCloudCp: () => ({ ready: true, client: cloud.client, baseUrl: "https://cp.test", userId: "u-1" }),
}));
vi.mock("../hooks/useCloudOffering", () => ({
	useCloudOffering: () => ({ ready: true, features: cloud.features }),
}));
vi.mock("@tanstack/react-router", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-router")>()),
	useNavigate: () => navigateMock,
}));

const session = { id: "p-1", workspaceId: "p", title: "Fix login", status: "idle" } as unknown as WorkspaceSession;

const cloudSession = { ...session, id: "c-1", mode: "chat", cloud: { orgId: "org-1" } } as unknown as WorkspaceSession;

/** Fork on a session's latest finished turn. */
function latestTurnFork(s: WorkspaceSession) {
	return (
		<ForkSessionContext.Provider value={s}>
			<LatestForkTurnContext.Provider value="t-4">
				<ForkableTurnContext.Provider value="t-4"><TurnForkButton /></ForkableTurnContext.Provider>
			</LatestForkTurnContext.Provider>
		</ForkSessionContext.Provider>
	);
}

function renderControls(ui: ReactNode = latestTurnFork(session)) {
	const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
	return render(
		<QueryClientProvider client={client}>
			<TooltipProvider>{ui}</TooltipProvider>
		</QueryClientProvider>,
	);
}

describe("session fork controls", () => {
	beforeEach(() => {
		getMock.mockResolvedValue({ data: { allowed: true, suggestedName: "Fork of Fix login" } });
		postMock.mockResolvedValue({ data: { sessionId: "p-9", displayName: "Fork of Fix login" } });
		useUiStore.setState({ developerMode: true });
	});
	afterEach(() => {
		vi.clearAllMocks();
		useUiStore.setState({ developerMode: false });
	});

	it("shows without developer mode", async () => {
		useUiStore.setState({ developerMode: false });
		renderControls();
		expect(await screen.findByRole("button", { name: "Fork" })).toBeInTheDocument();
	});

	it("forks in one click and opens the new session", async () => {
		renderControls();
		const button = await screen.findByRole("button", { name: "Fork" });
		await waitFor(() => expect(button).toBeEnabled());
		fireEvent.click(button);
		await waitFor(() => expect(navigateMock).toHaveBeenCalled());
		expect(postMock).toHaveBeenCalledWith("/api/v1/sessions/{sessionId}/fork", expect.objectContaining({
			params: { path: { sessionId: "p-1" } },
		}));
		expect(JSON.stringify(navigateMock.mock.calls[0][0])).toContain("p-9");
	});

	it("sends one request across a double click", async () => {
		let resolve: (value: unknown) => void = () => {};
		postMock.mockReturnValue(new Promise((r) => { resolve = r; }));
		renderControls();
		const button = await screen.findByRole("button", { name: "Fork" });
		await waitFor(() => expect(button).toBeEnabled());
		fireEvent.click(button);
		fireEvent.click(button);
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));
		resolve({ data: { sessionId: "p-9", displayName: "Fork of Fix login" } });
		await waitFor(() => expect(navigateMock).toHaveBeenCalledTimes(1));
		expect(postMock).toHaveBeenCalledTimes(1);
	});

	it("is disabled with the refusal message", async () => {
		getMock.mockResolvedValue({ data: { allowed: false, refusal: { code: "FORK_SOURCE_BUSY", message: "Wait for the agent to go idle to fork this session." } } });
		renderControls();
		const button = await screen.findByRole("button", { name: "Fork" });
		await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
		expect(button).toHaveAttribute("title", "Wait for the agent to go idle to fork this session.");
		fireEvent.click(button);
		expect(postMock).not.toHaveBeenCalled();
	});

	it("forks from the latest turn's action row in a chat", async () => {
		const chat = { ...session, mode: "chat" } as WorkspaceSession;
		renderControls(
			<ForkSessionContext.Provider value={chat}>
				<LatestForkTurnContext.Provider value="t-4">
					<ForkableTurnContext.Provider value="t-4"><TurnForkButton /></ForkableTurnContext.Provider>
					<ForkableTurnContext.Provider value="t-3"><TurnForkButton /></ForkableTurnContext.Provider>
					<ForkableTurnContext.Provider value={null}><TurnForkButton /></ForkableTurnContext.Provider>
				</LatestForkTurnContext.Provider>
			</ForkSessionContext.Provider>,
		);
		const buttons = await screen.findAllByRole("button", { name: "Fork" });
		// One on the latest turn; none on older turns.
		expect(buttons).toHaveLength(1);
		expect(buttons[0]).toHaveAttribute("data-testid", "fork-turn");
		await waitFor(() => expect(buttons[0]).toHaveAttribute("aria-disabled", "false"));
		fireEvent.click(buttons[0]);
		await waitFor(() => expect(navigateMock).toHaveBeenCalled());
	});

	it("asks again once a new fork finishes setting up", async () => {
		const preparing = { ...session, provisionState: "provisioning" } as WorkspaceSession;
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const view = (s: WorkspaceSession) => (
			<QueryClientProvider client={client}><TooltipProvider>{latestTurnFork(s)}</TooltipProvider></QueryClientProvider>
		);
		const { rerender } = render(view(preparing));
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));
		rerender(view({ ...preparing, provisionState: "ready" } as WorkspaceSession));
		await waitFor(() => expect(getMock).toHaveBeenCalledTimes(2));
	});

	it("forks an older turn where the agent can", async () => {
		getMock.mockResolvedValue({ data: { allowed: true, anyTurn: true } });
		const chat = { ...session, mode: "chat" } as WorkspaceSession;
		renderControls(
			<ForkSessionContext.Provider value={chat}>
				<LatestForkTurnContext.Provider value="t-4">
					<ForkableTurnContext.Provider value="t-2"><TurnForkButton /></ForkableTurnContext.Provider>
				</LatestForkTurnContext.Provider>
			</ForkSessionContext.Provider>,
		);
		const button = await screen.findByRole("button", { name: "Fork" });
		await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "false"));
		fireEvent.click(button);
		await waitFor(() => expect(postMock).toHaveBeenCalled());
		expect(postMock.mock.calls[0][1].body).toMatchObject({ turnId: "t-2" });
	});

	it("forks a Cloud session through its control plane and opens the fork", async () => {
		cloud.client.getSessionForkOptions.mockResolvedValue({ allowed: true, anyTurn: false, turnIds: ["t-4"], forks: [], sourcePRs: [] });
		cloud.client.forkSession.mockResolvedValue({ session: { id: "c-9" }, textHandoff: false });
		renderControls(latestTurnFork(cloudSession));
		const button = await screen.findByRole("button", { name: "Fork" });
		await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "false"));
		fireEvent.click(button);
		await waitFor(() => expect(navigateMock).toHaveBeenCalled());
		expect(cloud.client.getSessionForkOptions).toHaveBeenCalledWith("org-1", "c-1", expect.anything());
		expect(cloud.client.forkSession).toHaveBeenCalledWith("org-1", "c-1", { turnId: "t-4" }, { idempotencyKey: expect.any(String) });
		expect(JSON.stringify(navigateMock.mock.calls[0][0])).toContain("c-9");
		expect(getMock).not.toHaveBeenCalled();
		expect(postMock).not.toHaveBeenCalled();
	});

	it("offers Fork on a Cloud session's older turns only where its control plane lists them", async () => {
		cloud.client.getSessionForkOptions.mockResolvedValue({ allowed: true, anyTurn: true, turnIds: ["t-4", "t-3"], forks: [], sourcePRs: [] });
		renderControls(
			<ForkSessionContext.Provider value={cloudSession}>
				<LatestForkTurnContext.Provider value="t-4">
					<div data-testid="t-3"><ForkableTurnContext.Provider value="t-3"><TurnForkButton /></ForkableTurnContext.Provider></div>
					<div data-testid="t-2"><ForkableTurnContext.Provider value="t-2"><TurnForkButton /></ForkableTurnContext.Provider></div>
				</LatestForkTurnContext.Provider>
			</ForkSessionContext.Provider>,
		);
		expect(await within(screen.getByTestId("t-3")).findByRole("button", { name: "Fork" })).toBeInTheDocument();
		expect(within(screen.getByTestId("t-2")).queryByRole("button", { name: "Fork" })).toBeNull();
	});

	it("offers no Fork on a Cloud session's latest turn its control plane does not list, unless to say why", async () => {
		// The latest turn failed after the last one that finished: nothing is listed.
		cloud.client.getSessionForkOptions.mockResolvedValue({ allowed: true, anyTurn: false, turnIds: [], forks: [], sourcePRs: [] });
		const { unmount } = renderControls(latestTurnFork(cloudSession));
		await waitFor(() => expect(cloud.client.getSessionForkOptions).toHaveBeenCalled());
		await waitFor(() => expect(screen.queryByRole("button", { name: "Fork" })).toBeNull());
		unmount();

		cloud.client.getSessionForkOptions.mockResolvedValue({
			allowed: false, anyTurn: false, turnIds: [], forks: [], sourcePRs: [],
			refusal: { code: "FORK_SOURCE_BUSY", message: "Wait for the agent to go idle to fork this session." },
		});
		renderControls(latestTurnFork(cloudSession));
		const button = await screen.findByRole("button", { name: "Fork" });
		await waitFor(() => expect(button).toHaveAttribute("title", "Wait for the agent to go idle to fork this session."));
		expect(button).toHaveAttribute("aria-disabled", "true");
	});

	it("offers no Fork on a teammate's Cloud session", async () => {
		cloud.client.getSessionForkOptions.mockResolvedValue({
			allowed: false, anyTurn: false, turnIds: [], forks: [], sourcePRs: [],
			refusal: { code: "FORK_NOT_ALLOWED", message: "Only the person who started this session can fork it." },
		});
		renderControls(latestTurnFork(cloudSession));
		await waitFor(() => expect(cloud.client.getSessionForkOptions).toHaveBeenCalled());
		// The refusal settles after the options read; one tick is not always enough on a loaded runner.
		await waitFor(() => expect(screen.queryByRole("button", { name: "Fork" })).toBeNull());
	});

	it("asks a Cloud session's fork options again once a newer turn finishes", async () => {
		cloud.client.getSessionForkOptions.mockResolvedValue({ allowed: true, anyTurn: false, turnIds: ["t-4"], forks: [], sourcePRs: [] });
		const view = (latest: string) => (
			<ForkSessionContext.Provider value={cloudSession}>
				<LatestForkTurnContext.Provider value={latest}>
					<ForkableTurnContext.Provider value={latest}><TurnForkButton /></ForkableTurnContext.Provider>
				</LatestForkTurnContext.Provider>
			</ForkSessionContext.Provider>
		);
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const wrap = (ui: ReactNode) => <QueryClientProvider client={client}><TooltipProvider>{ui}</TooltipProvider></QueryClientProvider>;
		const { rerender } = render(wrap(view("t-4")));
		await waitFor(() => expect(cloud.client.getSessionForkOptions).toHaveBeenCalledTimes(1));
		rerender(wrap(view("t-5")));
		await waitFor(() => expect(cloud.client.getSessionForkOptions).toHaveBeenCalledTimes(2));
	});

	it("offers no Fork on a Cloud session until its control plane offers forks", async () => {
		cloud.features = [];
		try {
			renderControls(latestTurnFork(cloudSession));
			await act(async () => {});
			expect(screen.queryByRole("button", { name: "Fork" })).toBeNull();
			expect(cloud.client.getSessionForkOptions).not.toHaveBeenCalled();
		} finally {
			cloud.features = ["session-fork"];
		}
	});

	it("shows a Cloud refusal from the session menu as a toast", async () => {
		cloud.client.forkSession.mockRejectedValue(new Error("Wait for the agent to go idle to fork this session."));
		const toast = vi.fn();
		useUiStore.setState({ showGlobalToast: toast } as never);
		const client = new QueryClient();
		const { result } = renderHook(() => useForkSessionFromMenu(), {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		result.current(cloudSession);
		await waitFor(() => expect(toast).toHaveBeenCalled());
		expect(cloud.client.forkSession).toHaveBeenCalledWith("org-1", "c-1", {}, { idempotencyKey: expect.any(String) });
		expect(String(toast.mock.calls[0][1])).toContain("Wait for the agent to go idle");
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("sends a lost menu request's id again when the same session is forked again", async () => {
		cloud.client.forkSession.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce({ session: { id: "c-9" }, textHandoff: false });
		useUiStore.setState({ showGlobalToast: vi.fn() } as never);
		const client = new QueryClient();
		const { result } = renderHook(() => useForkSessionFromMenu(), {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		result.current(cloudSession);
		await waitFor(() => expect(cloud.client.forkSession).toHaveBeenCalledTimes(1));
		await act(async () => {});
		result.current(cloudSession);
		await waitFor(() => expect(navigateMock).toHaveBeenCalled());
		const keys = cloud.client.forkSession.mock.calls.map((call) => call[3].idempotencyKey);
		expect(keys[1]).toBe(keys[0]);
	});

	it("forks from the session menu and opens the fork", async () => {
		const client = new QueryClient();
		const { result } = renderHook(() => useForkSessionFromMenu(), {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		result.current({ ...session, mode: "tui" } as WorkspaceSession);
		await waitFor(() => expect(navigateMock).toHaveBeenCalled());
		expect(JSON.stringify(navigateMock.mock.calls[0][0])).toContain("p-9");
	});

	it("shows a refusal from the session menu as a toast", async () => {
		postMock.mockResolvedValue({ error: { code: "FORK_SOURCE_BUSY", message: "Wait for the agent to go idle to fork this session." } });
		const toast = vi.fn();
		useUiStore.setState({ showGlobalToast: toast } as never);
		const client = new QueryClient();
		const { result } = renderHook(() => useForkSessionFromMenu(), {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		result.current(session);
		await waitFor(() => expect(toast).toHaveBeenCalled());
		expect(String(toast.mock.calls[0][1])).toContain("Wait for the agent to go idle");
		expect(navigateMock).not.toHaveBeenCalled();
	});

	it("says a fork's agent was given its conversation as text", async () => {
		getMock.mockResolvedValue({ data: { allowed: true, forkedFrom: { sessionId: "p-0", title: "Fix login", sourceExists: true, textHandoff: true } } });
		renderControls(<ForkSessionContext.Provider value={session}><ForkTextCopyNotice /></ForkSessionContext.Provider>);
		expect(await screen.findByTestId("fork-text-copy-notice")).toHaveTextContent("Forked from Fix login. This agent can't copy its own conversation");
	});

	it("says nothing for a fork that copied its conversation natively", async () => {
		getMock.mockResolvedValue({ data: { allowed: true, forkedFrom: { sessionId: "p-0", title: "Fix login", sourceExists: true } } });
		renderControls(<ForkSessionContext.Provider value={session}><ForkTextCopyNotice /></ForkSessionContext.Provider>);
		await waitFor(() => expect(getMock).toHaveBeenCalled());
		expect(screen.queryByTestId("fork-text-copy-notice")).toBeNull();
	});

	it("greys out the menu's Fork session with the reason as its tooltip when forking isn't possible", async () => {
		getMock.mockResolvedValue({ data: { allowed: false, refusal: { code: "FORK_ORCHESTRATOR", message: "Orchestrators can't be forked." } } });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const remote = { ...session, hostId: "host-1", prs: [] } as unknown as WorkspaceSession;
		const { result } = renderHook(() => useSessionMenuEntries(remote), {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		await waitFor(() => {
			const fork = result.current.find((entry) => entry.id === "session-fork");
			expect(fork).toMatchObject({ disabled: true, title: "Orchestrators can't be forked." });
			// No second line under the label: it would widen the fixed-width menu.
			expect(fork).not.toHaveProperty("description");
		});
	});

	it("leaves the menu's Fork session on where forking is possible", async () => {
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const remote = { ...session, hostId: "host-1", prs: [] } as unknown as WorkspaceSession;
		const { result } = renderHook(() => useSessionMenuEntries(remote), {
			wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
		});
		await waitFor(() => expect(getMock).toHaveBeenCalled());
		await waitFor(() => expect(result.current.find((entry) => entry.id === "session-fork")).toMatchObject({ disabled: false }));
	});

	it("doesn't re-render a turn's Fork button when the timeline re-renders with the same turn", async () => {
		let renders = 0;
		const Button = memo(function Button() {
			return (
				<Profiler id="fork" onRender={() => { renders++; }}>
					<TurnForkButton />
				</Profiler>
			);
		});
		const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		// The timeline re-renders on every streaming tick, recreating its providers.
		const timeline = () => (
			<QueryClientProvider client={client}>
				<TooltipProvider>
					<ForkSessionContext.Provider value={session}>
						<LatestForkTurnContext.Provider value={"t-" + 4}>
							<ForkableTurnContext.Provider value={"t-" + 4}><Button /></ForkableTurnContext.Provider>
						</LatestForkTurnContext.Provider>
					</ForkSessionContext.Provider>
				</TooltipProvider>
			</QueryClientProvider>
		);
		const { rerender } = render(timeline());
		await screen.findByRole("button", { name: "Fork" });
		await waitFor(() => expect(getMock).toHaveBeenCalled());
		await act(async () => {});
		const settled = renders;
		rerender(timeline());
		rerender(timeline());
		expect(renders).toBe(settled);
	});

	it("still renders for a session on a remote host that has disconnected", async () => {
		const offline = { ...session, hostId: "gone" } as WorkspaceSession;
		renderControls(latestTurnFork(offline));
		const button = await screen.findByRole("button", { name: "Fork" });
		await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
		expect(getMock).not.toHaveBeenCalled();
	});

	it("asks again when a disconnected remote host reconnects", async () => {
		remote.online = false;
		const onRemote = { ...session, hostId: "flaky" } as WorkspaceSession;
		renderControls(latestTurnFork(onRemote));
		const button = await screen.findByRole("button", { name: "Fork" });
		await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
		act(() => {
			remote.online = true;
			for (const listener of remote.listeners) listener();
		});
		await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "false"));
		expect(getMock).toHaveBeenCalledTimes(1);
	});

	it("allows retrying Fork when a failed fork settles while hidden in KeepRecentAlive", async () => {
		let resolveFirst!: (value: unknown) => void;
		postMock
			.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }))
			.mockResolvedValueOnce({ data: { sessionId: "p-10", displayName: "Fork 2" } });
		const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
		const other = { ...session, id: "p-2", title: "Other" } as unknown as WorkspaceSession;
		const view = (active: WorkspaceSession) => (
			<QueryClientProvider client={client}>
				<TooltipProvider>
					<KeepRecentAlive activeKey={active.id}>
						<div key={active.id}>{latestTurnFork(active)}</div>
					</KeepRecentAlive>
				</TooltipProvider>
			</QueryClientProvider>
		);
		const { rerender } = render(view(session));
		const button = await screen.findByRole("button", { name: "Fork" });
		await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "false"));
		fireEvent.click(button);
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(1));

		act(() => rerender(view(other)));
		await act(async () => {
			resolveFirst({ error: { code: "FORK_SOURCE_BUSY", message: "Busy" } });
			await Promise.resolve();
		});

		act(() => rerender(view(session)));
		const visibleButton = queryShown<HTMLButtonElement>('[data-testid="fork-turn"]')!;
		await waitFor(() => expect(visibleButton).toHaveAttribute("aria-disabled", "false"));
		fireEvent.click(visibleButton);
		await waitFor(() => expect(postMock).toHaveBeenCalledTimes(2));
	});
});
