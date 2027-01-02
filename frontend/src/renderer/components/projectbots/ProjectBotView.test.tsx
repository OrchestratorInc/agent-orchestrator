import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { saved, state, navigate, setBot, refetch, ensureEnabled, ensureSwitches } = vi.hoisted(() => ({
	saved: vi.fn((_sessionId?: string): object => ({ kept: false })),
	ensureEnabled: vi.fn(),
	ensureSwitches: vi.fn(),
	state: {
		workspace: undefined as object | undefined,
		ensure: { data: undefined as object | undefined, error: null as object | null, errorUpdateCount: 0 },
		agents: [] as string[],
		hosts: [] as object[],
		hostsSettled: false,
		cloudLoading: false,
		cloudUserId: undefined as string | undefined,
	},
	navigate: vi.fn(),
	setBot: vi.fn(),
	refetch: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useSavedTerminal", () => ({
	useSavedTerminal: (sessionId?: string) => ({ data: sessionId ? saved(sessionId) : undefined, isLoading: false, isPending: !sessionId, isSuccess: Boolean(sessionId), error: null }),
	useTerminalTranscript: () => ({ lines: [{ key: "1", kind: "user", text: "Fix the build" }, { key: "2", kind: "agent", text: "Fixed." }], reading: false, error: null, loadingEarlier: false }),
}));
vi.mock("../../hooks/useOrchestratorMode", () => ({ useOrchestratorMode: () => "v2" }));
vi.mock("../../hooks/useProviderConnections", () => ({ useProviderConnections: () => ({ isSuccess: true, data: state.agents.map((provider) => ({ id: provider, provider, label: "default", validationState: "valid" })) }) }));
vi.mock("../../hooks/useCloudMeUserId", () => ({ useCloudMeUserId: () => state.cloudUserId }));
vi.mock("../../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ selfServeBilling: true, canManageBilling: true }) }));
vi.mock("../../hooks/useHostConnection", () => ({
	useHostConnection: () => ({}),
	useConnectedHosts: () => (state.hosts as Array<{ hostId: string; status: string }>).filter((host) => host.status === "connected").map((host) => host.hostId),
}));
vi.mock("../../lib/shell-context", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../lib/shell-context")>()),
	useShellMaybe: () => ({ daemonStatus: { state: "ready" }, remoteHosts: state.hosts, remoteHostsSettled: state.hostsSettled }),
}));
vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useCloudWorkspacesLoading: () => state.cloudLoading,
	useWorkspaceQuery: () => ({ data: state.workspace ? [state.workspace] : [], isLoading: false }),
	useRemoteHostWorkspacesQuery: () => ({ data: state.workspace ? [state.workspace] : [], isLoading: false }),
}));
vi.mock("../../hooks/useProjectBot", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useProjectBot")>()),
	useEnsureChatOrchestrator: (_id: string, _target: object, enabled: boolean, switchToV2: boolean) => {
		ensureEnabled(enabled);
		ensureSwitches(switchToV2);
		return { ...state.ensure, refetch };
	},
	useSetOrchestratorIdentity: () => ({ mutate: setBot, isPending: false, error: null }),
	useProjectRepos: () => ({ data: [] }),
	useOrchestratorArrival: () => async () => undefined,
}));
vi.mock("../bots/bot-ops", async (importOriginal) => ({
	...(await importOriginal<typeof import("../bots/bot-ops")>()),
	useProjectBotOps: () => ({}),
}));
// The page itself is the bots' page; here it shows what it was given.
vi.mock("../bots/BotChatSurface", async (importOriginal) => ({
	...(await importOriginal<typeof import("../bots/BotChatSurface")>()),
	BotChatSurface: ({ bot, headerAction, cover, arrival, noHome }: { bot: { name: string; homeSessionId?: string }; headerAction: ReactNode; cover?: { title: string; content: ReactNode }; arrival?: object; noHome: ReactNode }) => (
		<div data-testid="surface">
			<h1>{cover?.title ?? bot.name}</h1>
			{headerAction}
			{cover?.content}
			{bot.homeSessionId ? <p>{arrival ? "arriving" : "chat"} {bot.homeSessionId}</p> : noHome}
		</div>
	),
}));
vi.mock("../SplitView", () => ({ SplitPaneTerminal: ({ session }: { session: { id: string } }) => <p>terminal {session.id}</p> }));
vi.mock("../bots/BotCharacterPicker", () => ({ BotCharacterPicker: () => <span>characters</span> }));
vi.mock("../bots/BotColorPicker", () => ({ BotColorPicker: () => <span>colours</span> }));

import { useUiStore } from "../../stores/ui-store";
import { aoBridge } from "../../lib/bridge";
import { restoreRecentPlaces, trackRecentPlaces } from "../../lib/recent-places";
import { publishSavedRows, type SidebarSnapshot } from "../../lib/sidebar-snapshot";
import { ProjectBotView, useProjectWorkspace } from "./ProjectBotView";

const bot = { name: "Ops", color: "blue", objective: "", setUp: true, nameSet: false };

function show(hostId?: string) {
	return render(<ProjectBotView projectId="ao" hostId={hostId} panelOpen={false} onPanelOpenChange={() => undefined} />);
}

describe("ProjectBotView", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [], identity: bot };
		state.ensure = { data: undefined, error: null, errorUpdateCount: 0 };
		state.hosts = [];
		state.hostsSettled = false;
		state.cloudLoading = false;
	});

	it("is still loading a project not found while the Cloud projects are read", () => {
		const lookup = () => renderHook(() => useProjectWorkspace("ao")).result.current.loading;
		state.cloudLoading = true;
		expect(lookup()).toBe(false);
		state.workspace = undefined;
		expect(lookup()).toBe(true);
		state.cloudLoading = false;
		expect(lookup()).toBe(false);
	});

	it("stays on a saved machine project whose list cannot be read, and leaves once it is gone", () => {
		state.workspace = undefined;
		state.hosts = [{ hostId: "h1", label: "Studio", status: "connected" }];
		state.hostsSettled = true;
		const saved = { workspaces: [], remoteWorkspaces: [{ id: "ao", name: "ao", path: "/code/ao", hostId: "h1", sessions: [] }], hosts: [] } as unknown as SidebarSnapshot;
		const none = { workspaces: [], remoteWorkspaces: [] };
		publishSavedRows("account", saved, none, () => "failed");
		show("h1");
		expect(screen.getByRole("alert")).toHaveTextContent("Could not load orchestrators.");
		expect(navigate).not.toHaveBeenCalled();
		act(() => publishSavedRows("account", saved, none, () => "ready"));
		expect(navigate).toHaveBeenCalledWith({ to: "/" });
		publishSavedRows(undefined, undefined, none, () => "ready");
	});

	it("only steps back, without going Home too, when a project reopened from the last run is gone from the saved sidebar", async () => {
		const { createHashHistory } = await vi.importActual<typeof import("@tanstack/react-router")>("@tanstack/react-router");
		vi.spyOn(aoBridge.recentPlaces, "read").mockReturnValueOnce({ at: 1, places: [{ at: 0, href: "/usage" }, { at: 1, href: "/projects/ao" }] });
		window.history.replaceState(null, "", "/");
		await restoreRecentPlaces();
		const history = createHashHistory();
		const stop = trackRecentPlaces(history);
		state.workspace = undefined;
		const saved = { workspaces: [{ id: "ao", name: "ao", path: "/code/ao", sessions: [] }], remoteWorkspaces: [], hosts: [] } as unknown as SidebarSnapshot;
		const none = { workspaces: [], remoteWorkspaces: [] };
		publishSavedRows("account", saved, none, () => "pending");
		show();
		expect(history.location.pathname).toBe("/projects/ao");
		act(() => publishSavedRows("account", saved, none, () => "ready"));
		await waitFor(() => expect(history.location.pathname).toBe("/usage"));
		expect(navigate).not.toHaveBeenCalled();
		publishSavedRows(undefined, undefined, none, () => "ready");
		stop();
		history.destroy();
		window.history.replaceState(null, "", "/");
	});

	it("shows the bots' page, setting the orchestrator up until it is ready", () => {
		state.ensure.data = { state: "switching" };
		const { rerender } = show();
		expect(screen.getByRole("heading", { name: "Ops" })).toBeInTheDocument();
		expect(screen.getByRole("status")).toHaveTextContent("Setting up Ops");

		state.ensure.data = { state: "ready", session: { id: "ao-orchestrator-1" } };
		rerender(<ProjectBotView projectId="ao" panelOpen={false} onPanelOpenChange={() => undefined} />);
		expect(screen.getByText("chat ao-orchestrator-1")).toBeInTheDocument();
	});

	it("opens the chat orchestrator the project lists while ensure-chat answers", () => {
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [{ id: "ao-orchestrator-1", kind: "orchestrator", mode: "chat", isTerminated: false }], identity: bot };
		show();
		expect(screen.getByText("chat ao-orchestrator-1")).toBeInTheDocument();
		expect(screen.queryByRole("status")).toBeNull();
	});

	it("opens a Cloud orchestrator the project lists in Chat straight away, running or paused", () => {
		for (const desiredState of ["running", "paused"]) {
			state.workspace = { id: "ao", name: "ao", path: "", kind: "cloud", cloudOrgId: "org-1", cloudOrchestratorMode: "v2", identity: bot,
				sessions: [{ id: "cloud-orch-1", kind: "orchestrator", mode: "chat", isTerminated: false, cloud: { orgId: "org-1", orchestratorV2: true, desiredState } }] };
			const { unmount } = show();
			expect(screen.getByText("chat cloud-orch-1")).toBeInTheDocument();
			expect(screen.queryByRole("status")).toBeNull();
			unmount();
		}
	});

	it("sets a Cloud orchestrator up until ensure-chat answers when it is stopped or its project switches to V2 first", () => {
		const listed = (desiredState: string) => [{ id: "cloud-orch-1", kind: "orchestrator", mode: "chat", isTerminated: false, cloud: { orgId: "org-1", desiredState } }];
		for (const [mode, desiredState] of [["v2", "stopped"], ["v1", "running"]]) {
			state.workspace = { id: "ao", name: "ao", path: "", kind: "cloud", cloudOrgId: "org-1", cloudOrchestratorMode: mode, identity: bot, sessions: listed(desiredState) };
			const { unmount } = show();
			expect(screen.getByRole("status")).toHaveTextContent("Setting up Ops");
			unmount();
		}
	});

	it("says the orchestrator is still working in its terminal, and adds a retry when that lasts", async () => {
		vi.useFakeTimers();
		try {
			state.ensure.data = { state: "waiting", reasonCode: "SESSION_TURN_ACTIVE", session: { id: "ao-1" } };
			const { rerender } = show();
			expect(screen.getByRole("status")).toHaveTextContent("Ops is still working in its terminal.");
			act(() => void vi.advanceTimersByTime(29_000));
			expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
			// Polls that swing between waiting and draining are the same wait.
			state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [{ id: "ao-1", kind: "orchestrator", mode: "tui", activity: { state: "active" } }], identity: bot };
			state.ensure.data = { state: "switching", session: { id: "ao-1" }, transition: { phase: "draining" } };
			rerender(<ProjectBotView projectId="ao" panelOpen={false} onPanelOpenChange={() => undefined} />);
			act(() => void vi.advanceTimersByTime(2_000));
			expect(screen.getByRole("status")).toHaveTextContent("answer it in the terminal");
		} finally {
			vi.useRealTimers();
		}
		await userEvent.click(screen.getByRole("button", { name: "Open terminal" }));
		expect(navigate).toHaveBeenCalledWith({ to: "/projects/$projectId/sessions/$sessionId", params: { projectId: "ao", sessionId: "ao-1" } });
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(refetch).toHaveBeenCalled();
	});

	it("shows the terminal it waits for, with all it said and does", () => {
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [{ id: "ao-1", kind: "orchestrator", mode: "tui", activity: { state: "active" } }], identity: bot };
		state.ensure.data = { state: "switching", session: { id: "ao-1" }, transition: { phase: "draining" } };
		show();
		expect(screen.getByRole("status")).toHaveTextContent("Ops is still working in its terminal.");
		expect(screen.getByText("terminal ao-1")).toBeInTheDocument();
		state.workspace = { ...state.workspace, sessions: [{ id: "ao-1", kind: "orchestrator", mode: "tui", activity: { state: "blocked" } }] };
		show();
		expect(screen.getAllByRole("status")[1]).toHaveTextContent("Ops is waiting for your answer in its terminal.");
	});

	it("opens the chat while the orchestrator leaves its terminal", () => {
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [{ id: "ao-1", kind: "orchestrator", mode: "tui", activity: { state: "active" } }], identity: bot };
		state.ensure.data = { state: "switching", session: { id: "ao-1" }, transition: { phase: "draining", policy: "interrupt" } };
		show();
		expect(screen.getByText("arriving ao-1")).toBeInTheDocument();
		expect(screen.queryByText("terminal ao-1")).toBeNull();
	});

	it("shows the V1 terminal chat to read, its own or the one this chat took over from", async () => {
		const old = { id: "ao-1", kind: "orchestrator", mode: "tui", createdAt: "2026-01-01T00:00:00Z", isTerminated: true };
		const home = { id: "ao-2", kind: "orchestrator", mode: "chat", createdAt: "2026-01-02T00:00:00Z" };
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [home], identity: bot };
		state.ensure.data = { state: "ready", session: { id: "ao-2" } };
		const alone = show();
		expect(screen.queryByRole("button", { name: "View V1 terminal" })).toBeNull();
		alone.unmount();
		state.workspace = { ...state.workspace, sessions: [old, home] };
		const replaced = show();
		await userEvent.click(screen.getByRole("button", { name: "View V1 terminal" }));
		expect(screen.getByRole("heading")).toHaveTextContent("Ops · V1 terminal");
		expect(screen.getByText("Fixed.")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Back to chat" }));
		expect(screen.getByRole("heading")).toHaveTextContent("Ops");
		replaced.unmount();
		saved.mockReturnValue({ kept: false, movedAt: "2026-01-03T00:00:00Z" });
		state.workspace = { ...state.workspace, sessions: [home] };
		show();
		expect(screen.getByRole("button", { name: "View V1 terminal" })).toBeInTheDocument();
		saved.mockReturnValue({ kept: false });
	});

	it("asks for the terminal's unsent text to be sent or cleared before Chat opens", () => {
		state.ensure.data = { state: "waiting", reasonCode: "TERMINAL_DRAFT", session: { id: "ao-1" } };
		show();
		expect(screen.getByRole("status")).toHaveTextContent("You have unsent text in Ops's terminal.");
		expect(screen.getByRole("button", { name: "Open terminal" })).toBeInTheDocument();
	});

	it("says a switch that gave up on a busy terminal left it running", () => {
		state.ensure.data = { state: "failed", reasonCode: "DRAIN_DECISION_PENDING", session: { id: "ao-1" } };
		show();
		expect(screen.getByRole("alert")).toHaveTextContent("still running and nothing was changed");
		expect(screen.getByRole("button", { name: "Open terminal" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
	});

	it("says the same for a Cloud orchestrator whose terminal is busy", () => {
		state.workspace = { id: "ao", name: "ao", path: "", kind: "cloud", cloudOrgId: "org-1", cloudOrchestratorMode: "v2", sessions: [], identity: bot };
		state.agents = [];
		state.ensure.data = { state: "switching", session: { id: "ao-1" }, transition: { phase: "draining" } };
		const { rerender } = show();
		expect(screen.getByRole("status")).toHaveTextContent("Ops is still working in its terminal.");
		state.ensure.data = { state: "switching", session: { id: "ao-1" }, transition: { phase: "draining", policy: "interrupt" } };
		rerender(<ProjectBotView projectId="ao" panelOpen={false} onPanelOpenChange={() => undefined} />);
		expect(screen.queryByRole("status")).toBeNull();
		state.ensure.data = { state: "failed", reasonCode: "SOURCE_DRAIN_FAILED", session: { id: "ao-1" } };
		rerender(<ProjectBotView projectId="ao" panelOpen={false} onPanelOpenChange={() => undefined} />);
		expect(screen.getByRole("alert")).toHaveTextContent("still running and nothing was changed");
		expect(screen.getByRole("button", { name: "Open terminal" })).toBeInTheDocument();
	});

	it("shows why the switch failed with a retry", async () => {
		state.ensure.data = { state: "failed", reasonCode: "CHAT_AUTH_REQUIRED", reason: "Sign in to Claude Code on this computer." };
		show();
		expect(screen.getByRole("alert")).toHaveTextContent("Sign in to Claude Code on this computer.");
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(refetch).toHaveBeenCalled();
	});

	it("has the bot say its plan's limit is reached when Cloud refuses to start it", async () => {
		state.workspace = { id: "ao", name: "ao", path: "", kind: "cloud", cloudOrgId: "org-1", cloudOrchestratorMode: "v2", sessions: [], identity: bot };
		state.agents = ["codex"];
		state.ensure.data = { state: "failed", reasonCode: "WORKER_SLOTS_FULL", reason: "All your plan's running sessions are in use. Pause or archive one, or upgrade your plan." };
		show();
		const notice = screen.getByTestId("bot-limit-notice");
		expect(notice).toHaveTextContent("I can't start: your plan's limit is reached.");
		expect(notice).toHaveTextContent("All your plan's running sessions are in use.");
		expect(screen.getByRole("button", { name: "Upgrade plan" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Retry" }));
		expect(refetch).toHaveBeenCalled();
	});

	it("asks for a coding agent where a Cloud orchestrator can't start for want of one, and starts it once one is connected", async () => {
		state.workspace = { id: "ao", name: "ao", path: "", kind: "cloud", cloudOrgId: "org-1", cloudOrchestratorMode: "v2", sessions: [], identity: bot };
		state.agents = [];
		state.ensure.data = { state: "failed", reason: "Choose the agent this orchestrator runs on." };
		const view = show();
		expect(screen.getByRole("status")).toHaveTextContent("Connect a coding agent to run this orchestrator in Orchestrator Cloud.");
		expect(screen.queryByText("Choose the agent this orchestrator runs on.")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Go to Agents settings" }));
		expect(useUiStore.getState().settingsModal).toMatchObject({ scope: "global", section: "harness", harnessView: "cloud" });
		state.workspace = { ...state.workspace, id: "second" };
		view.rerender(<ProjectBotView projectId="second" panelOpen={false} onPanelOpenChange={() => undefined} />);
		expect(screen.getByRole("status")).toHaveTextContent("Connect a coding agent");
		expect(refetch).not.toHaveBeenCalled();
		state.agents = ["codex"];
		view.rerender(<ProjectBotView projectId="second" panelOpen={false} onPanelOpenChange={() => undefined} />);
		expect(refetch).toHaveBeenCalled();
		expect(screen.getByRole("alert")).toHaveTextContent("Choose the agent this orchestrator runs on.");
	});

	describe("on the first open of a project V2 converted", () => {
		beforeEach(() => useUiStore.setState({ settingsModal: null }));
		const unopened = (extra: object = {}) => ({ id: "ao", name: "ao", path: "/code/ao", sessions: [], identity: { ...bot, setUp: false }, ...extra });
		const history = { id: "ao-orchestrator-1", kind: "orchestrator", mode: "chat", isTerminated: false };

		it("offers its name and look, without an objective, and saves only what changed", async () => {
			state.workspace = unopened();
			show();
			expect(ensureEnabled).toHaveBeenLastCalledWith(false);
			expect(setBot).not.toHaveBeenCalled();
			expect(screen.queryByRole("radio", { name: /PR Reviewer/ })).not.toBeInTheDocument();
			expect(screen.queryByRole("textbox", { name: "Objective" })).not.toBeInTheDocument();
			const name = screen.getByRole("textbox", { name: "Name" });
			expect(name).toHaveValue("Ops");
			await userEvent.clear(name);
			await userEvent.type(name, "Release");
			await userEvent.click(screen.getByRole("button", { name: "Continue" }));
			expect(setBot.mock.calls.map(([body]) => body)).toEqual([{ setUp: true, name: "Release" }]);
		});

		it("skips with nothing but the set-up mark, and does not ask again", async () => {
			state.workspace = unopened();
			const view = show();
			await userEvent.click(screen.getByRole("button", { name: "Skip" }));
			expect(setBot.mock.calls.map(([body]) => body)).toEqual([{ setUp: true }]);
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
			state.workspace = unopened({ identity: bot });
			view.rerender(<ProjectBotView projectId="ao" panelOpen={false} onPanelOpenChange={() => undefined} />);
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
			expect(ensureEnabled).toHaveBeenLastCalledWith(true);
		});

		it("opens existing history behind the question instead of holding it", () => {
			state.workspace = unopened({ sessions: [history] });
			show();
			expect(screen.getByRole("dialog")).toBeInTheDocument();
			expect(screen.getByText("chat ao-orchestrator-1")).toBeInTheDocument();
			expect(ensureEnabled).toHaveBeenLastCalledWith(true);
		});

		it("asks only a Cloud project's creator, and nobody until it knows who is signed in", () => {
			state.workspace = unopened({ kind: "cloud", cloudOrgId: "org-1", cloudCreatedByUserId: "user-me" });
			state.cloudUserId = undefined;
			const view = show();
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
			expect(setBot).not.toHaveBeenCalled();
			state.cloudUserId = "user-me";
			view.rerender(<ProjectBotView projectId="ao" panelOpen={false} onPanelOpenChange={() => undefined} />);
			expect(screen.getByRole("dialog")).toBeInTheDocument();
			view.unmount();
			state.cloudUserId = "teammate";
			show();
			expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
			expect(setBot).not.toHaveBeenCalled();
		});
	});

	it("puts a self-hosted machine in V2 before its first orchestrator starts, but not to open one already in Chat", () => {
		state.hosts = [{ hostId: "box", label: "Box", status: "connected" }];
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [], identity: bot };
		show("box");
		expect(ensureSwitches).toHaveBeenLastCalledWith(true);
		show();
		expect(ensureSwitches).toHaveBeenLastCalledWith(false);
		state.workspace = { ...state.workspace, sessions: [{ id: "ao-orchestrator-1", kind: "orchestrator", mode: "chat", isTerminated: false }] };
		show("box");
		expect(ensureSwitches).toHaveBeenLastCalledWith(false);
	});

	it("tells the user to update a host whose daemon predates V2", () => {
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [] };
		state.hosts = [{ hostId: "h1", label: "Studio", status: "connected" }];
		show("h1");
		expect(screen.getByRole("alert")).toHaveTextContent("Update Studio to use Orchestrator V2");
	});

	it("shows the kept chat while its host reconnects, and a reconnecting page with nothing kept", () => {
		state.hosts = [{ hostId: "h1", label: "Studio", status: "offline", unreachable: true }];
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [{ id: "ao-1", kind: "orchestrator", mode: "chat", isTerminated: false }], identity: bot };
		const { unmount } = show("h1");
		expect(screen.getByText("chat ao-1")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).toBeNull();
		expect(ensureEnabled).not.toHaveBeenCalledWith(true);
		unmount();
		state.ensure = { data: undefined, error: new Error("socket hang up"), errorUpdateCount: 1 };
		const failedBefore = show("h1");
		expect(screen.getByText("chat ao-1")).toBeInTheDocument();
		expect(screen.queryByRole("alert")).toBeNull();
		state.hosts = [{ hostId: "h1", label: "Studio", status: "connected" }];
		failedBefore.rerender(<ProjectBotView projectId="ao" hostId="h1" panelOpen={false} onPanelOpenChange={() => undefined} />);
		expect(screen.getByText("chat ao-1")).toBeInTheDocument();
		state.ensure = { data: undefined, error: new Error("socket hang up"), errorUpdateCount: 2 };
		failedBefore.rerender(<ProjectBotView projectId="ao" hostId="h1" panelOpen={false} onPanelOpenChange={() => undefined} />);
		expect(screen.getByRole("alert")).toHaveTextContent("socket hang up");
		failedBefore.unmount();
		state.hosts = [{ hostId: "h1", label: "Studio", status: "offline", unreachable: true, wasConnected: true }];
		state.ensure = { data: undefined, error: null, errorUpdateCount: 0 };
		state.workspace = undefined;
		const second = show("h1");
		expect(screen.getByRole("heading", { name: "Reconnecting to Studio…" })).toBeVisible();
		expect(screen.getByRole("button", { name: "Retry Studio" })).toBeVisible();
		expect(navigate).not.toHaveBeenCalled();
		second.unmount();
		state.hosts = [];
		state.hostsSettled = true;
		show("h1");
		expect(navigate).toHaveBeenCalledWith({ to: "/" });
	});
});

describe("ProjectBotView after ready", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.hosts = [];
		state.ensure = { data: { state: "ready", session: { id: "ao-1" } }, error: null, errorUpdateCount: 0 };
	});

	it("asks again when another window ends the orchestrator it shows", () => {
		const orchestrator = { id: "ao-1", kind: "orchestrator", mode: "chat", isTerminated: false };
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [orchestrator], identity: bot };
		const { rerender } = show();
		expect(refetch).not.toHaveBeenCalled();
		state.workspace = { id: "ao", name: "ao", path: "/code/ao", sessions: [{ ...orchestrator, isTerminated: true }], identity: bot };
		rerender(<ProjectBotView projectId="ao" panelOpen={false} onPanelOpenChange={() => undefined} />);
		expect(refetch).toHaveBeenCalledTimes(1);
	});
});

describe("ProjectBotView for a guest of a project shared from another organization", () => {
	const shared = { id: "ao", name: "ao", path: "", kind: "cloud", cloudOrgId: "org-1", cloudOrchestratorMode: "v2", shared: { wholeProject: {} }, identity: { ...bot, setUp: false } };

	beforeEach(() => {
		vi.clearAllMocks();
		state.ensure = { data: undefined, error: null, errorUpdateCount: 0 };
	});

	it("joins the running orchestrator without starting it or asking to set it up", () => {
		state.workspace = { ...shared, sessions: [{ id: "orch-1", kind: "orchestrator", mode: "chat", status: "idle", isTerminated: false }] };
		show();
		expect(screen.getByText("chat orch-1")).toBeInTheDocument();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(ensureEnabled).not.toHaveBeenCalledWith(true);
	});

	it("says who starts it when it isn't running", () => {
		state.workspace = { ...shared, sessions: [] };
		show();
		expect(screen.getByRole("status")).toHaveTextContent("It starts when the project's owner opens it.");
		expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
	});
});
