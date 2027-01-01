import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useRef, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ObservedBrowserAgentActivity } from "../../hooks/useBrowserView";
import { useUiStore } from "../../stores/ui-store";
import type { WorkspaceSession } from "../../types/workspace";
import type { BotView } from "./bot-ops";

const browserState = vi.hoisted(() => ({
	viewId: "browser:bot-home-1",
	agentBrowserActive: false,
	agentBrowserActivity: null as ObservedBrowserAgentActivity | null,
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../../hooks/useBrowserView", () => ({
	useBrowserView: () => ({
		viewId: browserState.viewId,
		navState: { url: "", title: "", canGoBack: false, canGoForward: false, isLoading: false },
		openLink: vi.fn(async () => {}),
		agentBrowserActive: browserState.agentBrowserActive,
		agentBrowserActivity: browserState.agentBrowserActivity,
	}),
}));
vi.mock("../../hooks/useCloudCp", () => ({ useCloudCp: () => ({ ready: false, baseUrl: "" }) }));
vi.mock("../../hooks/useHostConnection", () => ({ useHostConnection: () => ({}) }));
vi.mock("../../lib/side-chats", () => ({
	useSideChatsAvailable: () => false,
	useSideChatTab: () => ({ showTab: false, sideChatTabs: undefined, onSideChatTabsChange: vi.fn(), onSideChatsChange: vi.fn() }),
}));
vi.mock("../BrowserPanel", () => ({ useBrowserAnnotationQueue: () => ({}) }));
vi.mock("../SessionArtifactsView", () => ({
	useFullscreenArtifact: () => ({ fullscreenArtifact: null, openFullscreenArtifact: vi.fn() }),
}));
vi.mock("../SessionFiles", () => ({ SessionFiles: () => null }));
vi.mock("../SessionInspector", () => ({
	SessionInspector: ({ view, artifactRequest }: { view?: string; artifactRequest?: { path: string } | null }) => <div data-testid="inspector" data-view={view ?? ""} data-artifact={artifactRequest?.path ?? ""} />,
	subagentTabId: () => undefined,
	subagentTabView: (id: string) => `subagent:${id}`,
}));
vi.mock("../SessionQuickDetails", () => ({
	QUICK_DETAILS_DOCK_MIN_WIDTH_PX: 900,
	QUICK_DETAILS_INSET_PX: 12,
	QUICK_DETAILS_RESERVE_PX: 260,
	SessionQuickDetailsFloatingPanel: () => null,
	SessionQuickDetailsPanel: () => null,
	SessionQuickDetailsTrigger: () => null,
}));
vi.mock("../SessionTabChat", () => ({ SessionTabChat: () => null }));
vi.mock("./BotMascot", () => ({ BotMascot: () => null }));
vi.mock("./BotPanel", () => ({ BOT_PANEL_FOLLOW_UPS_ID: "follow-ups", BotPanel: () => null }));
vi.mock("./bot-ops", () => ({
	useBotOps: () => ({ sessions: { data: [], isLoading: false }, prSessions: [], routines: { data: [] }, needsYou: [] }),
}));

import { useBotInspector } from "./BotInspector";

const bot = { id: "proj-1", name: "Bot", color: "teal", orchestrator: true } as unknown as BotView;

function Harness({ home, hostId, initialOpen = false }: { home: WorkspaceSession; hostId?: string; initialOpen?: boolean }) {
	const [panelOpen, setPanelOpen] = useState(initialOpen);
	const splitRef = useRef<HTMLDivElement | null>(null);
	const inspector = useBotInspector({
		bot,
		home,
		hostId,
		panelOpen,
		onPanelOpenChange: setPanelOpen,
		setupActive: false,
		settledClosed: !panelOpen,
		splitRef,
	});
	return (
		<div ref={splitRef} data-testid="panel-open" data-open={String(panelOpen)}>
			{inspector.enabled ? inspector.chat.browserHandoff : null}
			{inspector.enabled ? inspector.rail : null}
			<button type="button" onClick={() => setPanelOpen(false)}>close panel</button>
			<button type="button" onClick={() => setPanelOpen(true)}>open panel</button>
		</div>
	);
}

function renderHarness(home: WorkspaceSession, opts?: { hostId?: string; initialOpen?: boolean }) {
	const client = new QueryClient();
	const view = render(
		<QueryClientProvider client={client}>
			<Harness home={home} hostId={opts?.hostId} initialOpen={opts?.initialOpen} />
		</QueryClientProvider>,
	);
	return {
		...view,
		rerenderHome: (next: WorkspaceSession) =>
			view.rerender(
				<QueryClientProvider client={client}>
					<Harness home={next} hostId={opts?.hostId} initialOpen={opts?.initialOpen} />
				</QueryClientProvider>,
			),
	};
}

describe("useBotInspector browser_run integration", () => {
	beforeEach(() => {
		browserState.viewId = "browser:bot-home-1";
		browserState.agentBrowserActive = false;
		browserState.agentBrowserActivity = null;
		useUiStore.setState({ inspectorSessions: {} });
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("reveals Browser once per user message for browser_run, badges follow-up runs while closed, and clears unseen when reopened", async () => {
		const home = { id: "bot-home-1", kind: "orchestrator", mode: "chat", lastUserMessageAt: "2026-12-30T10:00:00Z" } as WorkspaceSession;
		const { rerenderHome } = renderHarness(home);

		const run = (commandId: string, nextHome = home, opts?: { active?: boolean; phase?: "started" | "finished" }) => {
			const active = opts?.active ?? true;
			browserState.agentBrowserActive = active;
			browserState.agentBrowserActivity = {
				viewId: browserState.viewId,
				active,
				action: "run",
				phase: opts?.phase ?? "started",
				commandId,
				startObserved: true,
			};
			rerenderHome(nextHome);
		};

		run("bot-run-1");
		expect(screen.getByTestId("panel-open")).toHaveAttribute("data-open", "true");
		expect(screen.getByTestId("inspector")).toHaveAttribute("data-view", "browser");

		await userEvent.click(screen.getByRole("button", { name: "close panel" }));
		expect(screen.getByTestId("panel-open")).toHaveAttribute("data-open", "false");

		run("bot-run-2");
		expect(screen.getByTestId("panel-open")).toHaveAttribute("data-open", "false");
		expect(useUiStore.getState().inspectorSessions["bot-home-1"]?.browserUnseen).toBe(true);

		await userEvent.click(screen.getByRole("button", { name: "open panel" }));
		expect(useUiStore.getState().inspectorSessions["bot-home-1"]?.browserUnseen).toBe(false);

		await userEvent.click(screen.getByRole("button", { name: "close panel" }));
		run("bot-run-2b", home, { active: false, phase: "finished" });
		expect(screen.getByTestId("panel-open")).toHaveAttribute("data-open", "false");
		expect(useUiStore.getState().inspectorSessions["bot-home-1"]?.browserUnseen).toBe(true);

		await userEvent.click(screen.getByRole("button", { name: "open panel" }));
		expect(useUiStore.getState().inspectorSessions["bot-home-1"]?.browserUnseen).toBe(false);

		await userEvent.click(screen.getByRole("button", { name: "close panel" }));
		expect(useUiStore.getState().inspectorSessions["bot-home-1"]?.browserUnseen).toBe(false);

		run("bot-run-3", { ...home, lastUserMessageAt: "2026-12-30T10:01:00Z" });
		expect(screen.getByTestId("panel-open")).toHaveAttribute("data-open", "true");
	});

	it("surfaces ComposerBrowserControl during a takeover hold on local bots and gives control back", async () => {
		const giveBack = vi.spyOn(window.ao!.browser, "giveBack");
		const home = { id: "bot-home-2", kind: "orchestrator", mode: "chat" } as WorkspaceSession;
		browserState.viewId = "browser:bot-home-2";
		browserState.agentBrowserActivity = {
			viewId: "browser:bot-home-2",
			active: false,
			action: "run",
			startObserved: false,
			personControl: { holdId: "hold-9" },
		};
		renderHarness(home);

		expect(screen.getByRole("status")).toHaveTextContent(/^You have controlGive back$/);
		await userEvent.click(screen.getByRole("button", { name: "You have control. The agent is waiting." }));
		expect(screen.getByTestId("panel-open")).toHaveAttribute("data-open", "true");
		expect(screen.getByTestId("inspector")).toHaveAttribute("data-view", "browser");

		await userEvent.click(screen.getByRole("button", { name: "Give back" }));
		expect(giveBack).toHaveBeenCalledWith({ viewId: "browser:bot-home-2", holdId: "hold-9" });
	});

	it("omits browser takeover handoff for Cloud, remote-host, and terminated bots", () => {
		browserState.viewId = "browser:bot-home-3";
		browserState.agentBrowserActivity = {
			viewId: "browser:bot-home-3",
			active: false,
			action: "run",
			startObserved: false,
			personControl: { holdId: "hold-1" },
		};

		const cloud = renderHarness({ id: "bot-home-3", kind: "orchestrator", mode: "chat", cloud: { orgId: "org-1" } } as WorkspaceSession);
		expect(screen.queryByTestId("composer-browser-handoff")).not.toBeInTheDocument();
		cloud.unmount();

		const remote = renderHarness({ id: "bot-home-3", kind: "orchestrator", mode: "chat" } as WorkspaceSession, { hostId: "host-1" });
		expect(screen.queryByTestId("composer-browser-handoff")).not.toBeInTheDocument();
		remote.unmount();

		act(() => useUiStore.setState({ inspectorSessions: {} }));
		renderHarness({ id: "bot-home-3", kind: "orchestrator", mode: "chat", isTerminated: true } as WorkspaceSession);
		expect(screen.queryByTestId("composer-browser-handoff")).not.toBeInTheDocument();
	});
});

describe("useBotInspector file requests", () => {
	const home = { id: "bot-home-1", kind: "orchestrator", mode: "chat" } as WorkspaceSession;
	beforeEach(() => useUiStore.setState({ inspectorSessions: {}, workspaceFileOpenRequest: null }));

	it("shows an artifact asked for before the page opened beside the chat, once", () => {
		useUiStore.getState().requestWorkspaceFileOpen("bot-home-1", "demo.webm", undefined, "artifact");
		renderHarness(home);
		expect(screen.getByTestId("panel-open")).toHaveAttribute("data-open", "true");
		expect(screen.getByTestId("inspector")).toHaveAttribute("data-view", "artifacts");
		expect(screen.getByTestId("inspector")).toHaveAttribute("data-artifact", "demo.webm");
		expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
	});

	it("opens Files for a workspace file", () => {
		renderHarness(home);
		act(() => useUiStore.getState().requestWorkspaceFileOpen("bot-home-1", "src/App.tsx"));
		expect(screen.getByTestId("inspector")).toHaveAttribute("data-view", "files");
		expect(useUiStore.getState().workspaceFileOpenRequest).toBeNull();
	});

	it("leaves another session's or another machine's request alone", () => {
		renderHarness(home, { hostId: "box" });
		act(() => useUiStore.getState().requestWorkspaceFileOpen("bot-home-1", "demo.webm", undefined, "artifact"));
		expect(screen.getByTestId("panel-open")).toHaveAttribute("data-open", "false");
		expect(useUiStore.getState().workspaceFileOpenRequest).not.toBeNull();
		act(() => useUiStore.getState().requestWorkspaceFileOpen("bot-home-1", "demo.webm", "box", "artifact"));
		expect(screen.getByTestId("inspector")).toHaveAttribute("data-artifact", "demo.webm");
	});
});
