import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";

const { state, navigate, surface, update, leaveBot, inspector, overview, presence } = vi.hoisted(() => ({
	state: {
		enabled: true,
		settings: {} as object | undefined,
		bot: undefined as Bot | undefined,
		// Other bots and home sessions by id, for switching between them.
		bots: {} as Record<string, Bot>,
		error: null as object | null,
		home: undefined as object | undefined,
		homes: {} as Record<string, object>,
		homeLoading: false,
		last: { isSuccess: true, data: { text: "Started 2 sessions.", fromUser: false } } as { isSuccess: boolean; isPending?: boolean; data: object | null },
		sessions: [] as object[],
	},
	navigate: vi.fn(),
	surface: vi.fn(),
	update: vi.fn(),
	leaveBot: vi.fn(),
	inspector: vi.fn(),
	overview: vi.fn(),
	presence: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useBotsExperience", () => ({ useBotsExperience: () => state.enabled }));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: state.settings }) }));
vi.mock("../../hooks/useBotReturnPlace", () => ({ useLeaveBot: () => leaveBot }));
vi.mock("../../hooks/useBots", async (importOriginal) => ({
	isBotNotFound: (await importOriginal<typeof import("../../hooks/useBots")>()).isBotNotFound,
	useBot: (id?: string) => ({ data: id ? state.bots[id] ?? state.bot : undefined, isLoading: false, error: state.error }),
	useBotSessions: () => ({ data: state.sessions }),
	useUpdateBot: () => ({ mutate: update, isPending: false }),
	useReplaceBotRepos: () => ({ mutateAsync: vi.fn(), isPending: false, error: null }),
	useBots: () => ({ data: [] }),
}));
vi.mock("../../hooks/useBotLastMessage", () => ({ useBotLastMessage: () => state.last }));
vi.mock("../../hooks/useWorkspaceQuery", async (importOriginal) => ({
	toWorkspaceSession: (await importOriginal<typeof import("../../hooks/useWorkspaceQuery")>()).toWorkspaceSession,
	useWorkspaceSession: (id: string) => ({ data: state.homes[id] ?? state.home, isLoading: state.homeLoading }),
}));
vi.mock("../chat/SessionChatSurface", async () => {
	const { useContext } = await import("react");
	const { BubbleReplies, HideLiveStartup } = await import("../chat/ChatTimelineItems");
	return {
		SessionChatSurface: (props: { session: { id: string }; timelineStart?: React.ReactNode }) => {
			// The startup row's hiding comes through context; record it with the props.
			surface({ ...props, hideStartup: useContext(HideLiveStartup), bubbles: useContext(BubbleReplies) });
			return <div data-testid="chat">{props.session.id}{props.timelineStart}</div>;
		},
	};
});
vi.mock("../chat/CloudSessionChatSurface", () => ({ CloudSessionChatSurface: ({ timelineStart }: { timelineStart?: React.ReactNode }) => <div data-testid="chat">{timelineStart}</div> }));
vi.mock("../../hooks/useCloudSessionPresence", () => ({ useCloudSessionPresence: presence }));
vi.mock("../PageTopbar", () => ({
	noDragStyle: undefined,
	PageTopbar: ({ lead, actions }: { lead: React.ReactNode; actions: React.ReactNode }) => <header>{lead}{actions}</header>,
	PageTopbarTrailingAction: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock("../SessionInspectorRail", async (importOriginal) => ({
	...(await importOriginal<typeof import("../SessionInspectorRail")>()),
	SessionInspectorRail: ({ isOpen, children, quickDetails }: { isOpen: boolean; children: React.ReactNode; quickDetails?: React.ReactNode }) => (
		<>
			{quickDetails}
			{isOpen ? <div data-testid="rail">{children}</div> : null}
		</>
	),
}));
// The modular sidebar's inspector and overview card, recorded with their props.
// The inspector draws the Side chat and Subagents boxes it is handed.
vi.mock("../SessionInspector", () => ({
	SessionInspector: (props: { summaryTab?: { label: string }; sideChatView?: React.ReactNode; subagentsView?: React.ReactNode }) => {
		inspector(props);
		return <div data-testid="inspector"><span>{props.summaryTab?.label}</span>{props.sideChatView}{props.subagentsView}</div>;
	},
}));
vi.mock("../SessionQuickDetails", () => ({
	QUICK_DETAILS_DOCK_MIN_WIDTH_PX: 940,
	QUICK_DETAILS_INSET_PX: 10,
	QUICK_DETAILS_RESERVE_PX: 316,
	SessionQuickDetailsFloatingPanel: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) => (isOpen ? <div data-testid="overview">{children}</div> : null),
	SessionQuickDetailsPanel: (props: { onOpenInspectorView: (view: string) => void }) => {
		overview(props);
		return <button type="button" onClick={() => props.onOpenInspectorView("browser")}>open Browser</button>;
	},
	SessionQuickDetailsTrigger: ({ onToggle }: { onToggle: () => void }) => <button type="button" onClick={onToggle}>overview</button>,
}));
vi.mock("../../hooks/useBrowserView", () => ({ useBrowserView: () => ({ navState: { url: "" } }) }));
vi.mock("../BrowserPanel", () => ({ useBrowserAnnotationQueue: () => ({}) }));
vi.mock("../../hooks/useHostConnection", () => ({ useHostConnection: () => ({ baseUrl: undefined }) }));
vi.mock("./BotPanel", () => ({ BotPanel: ({ bot }: { bot: Bot }) => <div data-testid="panel">{bot.name}</div> }));
vi.mock("./BotSetup", () => ({
	BotSetup: ({ onRecord }: { onRecord: (record: object) => void }) => (
		<div data-testid="setup">
			<button type="button" onClick={() => onRecord({ repos: { names: ["web"] }, done: true })}>finish setup</button>
		</div>
	),
	BotSetupGreeting: ({ plain }: { plain?: boolean }) => <p data-testid="greeting" data-plain={plain ? "" : undefined} />,
	BotSetupRecords: () => <ol data-testid="records" />,
	BotSetupReady: () => <p data-testid="ready" />,
	BotSetupStack: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./BotLookPopover", () => ({ BotLookPopover: () => <span>look</span> }));
vi.mock("./BotRepoTray", () => ({ BotRepoTray: () => <span>tray</span> }));

import { botChatItems } from "../../lib/bot-chat";
import { resetBotSetupCache } from "../../lib/bot-setup";
import { BotChatSurface } from "./BotChatSurface";
import { BotChatView } from "./BotChatView";
import { type BotOps, BotOpsProvider } from "./bot-ops";
import { BotPanel } from "./BotPanel";
import { useSessionReadStore } from "../../stores/session-read-store";
import { useUiStore } from "../../stores/ui-store";

const bot: Bot = {
	id: "b1",
	name: "Release bot",
	color: "teal",
	objective: "Ship it",
	runtime: "local",
	homeSessionId: "home-1",
	settings: { version: 1 },
	repos: [
		{ id: "r1", name: "web", path: "/src/web", addedAt: "2026-11-01T00:00:00Z", setup: {} },
		{ id: "r2", name: "api", path: "/src/api", addedAt: "2026-11-01T00:00:00Z", setup: {} },
	],
	createdAt: "2026-11-01T00:00:00Z",
	updatedAt: "2026-11-01T00:00:00Z",
};

type SurfaceProps = {
	welcomeHeading?: string;
	welcomePrompts?: boolean;
	composerTray?: unknown;
	timelineStart?: unknown;
	timelineStartWithOlder?: boolean;
	openDocked?: boolean;
	hideComposer?: boolean;
	hideStartup?: boolean;
	bubbles?: boolean;
};
const lastSurface = () => surface.mock.lastCall?.[0] as SurfaceProps;

describe("BotChatView", () => {
	beforeEach(() => {
		navigate.mockReset();
		surface.mockReset();
		update.mockReset();
		leaveBot.mockReset();
		state.error = null;
		state.enabled = true;
		state.settings = {};
		state.bot = bot;
		state.bots = {};
		state.home = { id: "home-1" };
		state.homes = {};
		state.homeLoading = false;
		state.last = { isSuccess: true, data: { text: "Started 2 sessions.", fromUser: false } };
		state.sessions = [];
		window.localStorage.clear();
		resetBotSetupCache();
		useUiStore.setState({ botChatStyles: {} });
	});


	it("shows the home session's chat under the bot's mascot and name (no repos), filtered by origin", () => {
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByRole("heading", { name: "Release bot" })).toBeInTheDocument();
		expect(screen.queryByText("web, api")).not.toBeInTheDocument();
		expect(screen.getByTestId("chat")).toHaveTextContent("home-1");
		expect(surface).toHaveBeenLastCalledWith(expect.objectContaining({ itemFilter: botChatItems }));
		expect(screen.queryByTestId("panel")).not.toBeInTheDocument();
	});

	it("draws the chat in this bot's style, keeping the same chat and panel when it changes", () => {
		useUiStore.getState().setBotChatStyle("other-bot", "full");
		render(<BotChatView botId="b1" panelOpen onPanelOpenChange={vi.fn()} />);
		expect(lastSurface().bubbles).toBe(true);
		const chat = screen.getByTestId("chat");
		const panel = screen.getByTestId("panel");
		act(() => useUiStore.getState().setBotChatStyle("b1", "full"));
		expect(lastSurface().bubbles).toBe(false);
		// Same nodes: a style only changes what the chat shows, it never mounts a new one.
		expect(screen.getByTestId("chat")).toBe(chat);
		expect(screen.getByTestId("panel")).toBe(panel);
	});

	it("asks a new bot's setup inside its chat, with no composer until it is answered, even with older messages unread", () => {
		// A new bot: no messages and no repos yet.
		state.bot = { ...bot, repos: [] };
		state.last = { isSuccess: true, data: null };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("setup"));
		expect(lastSurface()).toMatchObject({ openDocked: true, hideComposer: true, timelineStartWithOlder: true });
		expect(JSON.parse(window.localStorage.getItem("ao.bots.setup.b1") ?? "null")).toEqual({});
	});

	it("still asks a new bot's setup when its chat can't be read, instead of loading forever", () => {
		state.bot = { ...bot, repos: [] };
		state.last = { isSuccess: true, data: null };
		state.home = undefined;
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("setup")).toBeInTheDocument();
		expect(screen.queryByTestId("chat")).not.toBeInTheDocument();
		expect(screen.queryByText("Loading bot…")).not.toBeInTheDocument();
	});

	it("says the chat didn't start when it can't be read after setup, and waits while it is still loading", () => {
		state.home = undefined;
		state.homeLoading = true;
		const { rerender } = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByText("Loading bot…")).toBeInTheDocument();
		state.homeLoading = false;
		rerender(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByRole("alert")).toHaveTextContent("This bot's chat didn't start.");
	});

	it("asks at once, without the chat's Setting up session row, while the session is still starting", () => {
		// A new bot: no messages and no repos yet.
		state.bot = { ...bot, repos: [] };
		state.last = { isSuccess: true, data: null };
		state.home = { id: "home-1", provisionState: "provisioning" };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("setup"));
		// The chat hides its startup row; a failed start still shows.
		expect(lastSurface().hideStartup).toBe(true);
	});

	it("shows the chat's startup row again once the bot has a message", () => {
		state.home = { id: "home-1", provisionState: "provisioning" };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(lastSurface().hideStartup).toBe(false);
	});

	it("shows the startup row for the first message as soon as it is sent, before the last-message poll", () => {
		state.last = { isSuccess: true, data: null };
		state.home = { id: "home-1" };
		const { rerender } = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(lastSurface().hideStartup).toBe(true);
		state.home = { id: "home-1", lastUserMessageAt: "2026-12-05T10:00:00Z" };
		rerender(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(lastSurface().hideStartup).toBe(false);
	});

	it("keeps the chat once setup is done, with the answers at the top of the thread", async () => {
		// A new bot: no messages and no repos yet.
		state.bot = { ...bot, repos: [] };
		state.last = { isSuccess: true, data: null };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "finish setup" }));
		expect(screen.queryByTestId("setup")).not.toBeInTheDocument();
		expect(screen.getByTestId("chat")).toHaveTextContent("home-1");
		expect(lastSurface()).toMatchObject({ welcomeHeading: "What should this bot take on?", welcomePrompts: false });
		expect(lastSurface().composerTray).toBeTruthy();
		// It stays the chat: docked composer, no welcome page, the greeting and answers on top.
		expect(lastSurface()).toMatchObject({ openDocked: true, hideComposer: false, timelineStartWithOlder: false });
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("greeting"));
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("records"));
		// No repos (Add later), and the bot still says it is ready.
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("ready"));
	});

	it("says let's get started under the answers once the bot has repos too", async () => {
		state.bot = { ...bot, repos: [] };
		state.last = { isSuccess: true, data: null };
		const { rerender } = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "finish setup" }));
		state.bot = { ...bot, repos: [{ id: "r1", name: "web", path: "/code/web", addedAt: "2026-12-04T00:00:00Z", setup: {} }] };
		rerender(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("ready"));
	});

	it("leaves the opening of a chat made in the onboarding on this computer to the orchestrator itself", () => {
		window.localStorage.setItem("ao.bots.setup.b1", JSON.stringify({ page: true, repos: { names: ["web"] }, done: true }));
		state.last = { isSuccess: true, data: null };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByTestId("setup")).not.toBeInTheDocument();
		expect(screen.queryByTestId("greeting")).not.toBeInTheDocument();
		expect(screen.queryByTestId("ready")).not.toBeInTheDocument();
		expect(screen.queryByTestId("records")).not.toBeInTheDocument();
		// Nothing stands in for its hello, so the chat shows the start until it arrives.
		expect(lastSurface().hideStartup).toBe(false);
	});

	it("leaves a Cloud orchestrator's opening to it only in Orchestrator V2", () => {
		window.localStorage.setItem("ao.bots.setup.b1", JSON.stringify({ page: true, repos: { names: ["web"] }, done: true }));
		state.last = { isSuccess: true, data: null };
		const local = state.home as { id: string };
		state.home = { ...local, cloud: { orgId: "org-1", orchestratorV2: true } };
		const { rerender } = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByTestId("greeting")).not.toBeInTheDocument();
		expect(presence).toHaveBeenLastCalledWith("org-1", local.id, true);
		state.home = { ...local, cloud: { orgId: "org-1" } };
		rerender(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("greeting")).toHaveAttribute("data-plain");
	});

	it("keeps the answers in the chat of an orchestrator whose setup was asked there", () => {
		window.localStorage.setItem("ao.bots.setup.b1", JSON.stringify({ repos: { names: ["web"] }, done: true }));
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("records"));
		expect(screen.getByTestId("greeting")).not.toHaveAttribute("data-plain");
	});

	it("reopens a half-answered setup in the chat even after the chat has messages", () => {
		window.localStorage.setItem("ao.bots.setup.b1", JSON.stringify({ role: { role: "orchestrator" } }));
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("setup")).toBeInTheDocument();
	});

	it("opens a bot that already has a role on its chat, without setup", () => {
		state.last = { isSuccess: true, data: null };
		state.bot = { ...bot, settings: { version: 1, role: "orchestrator" } };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByTestId("setup")).not.toBeInTheDocument();
		expect(screen.getByTestId("chat")).toBeInTheDocument();
		expect(lastSurface().timelineStart).toBeUndefined();
	});

	it("shows the startup row while the last-message read is still out or failed, so a restarting bot shows its start", () => {
		window.localStorage.setItem("ao.bots.setup.b1", JSON.stringify({ repos: { names: ["web"] }, done: true }));
		state.home = { id: "home-1", provisionState: "provisioning" };
		state.last = { isSuccess: false, isPending: true, data: null } as typeof state.last;
		const { rerender } = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(lastSurface().hideStartup).toBe(false);
		state.last = { isSuccess: false, isPending: false, data: null } as typeof state.last;
		rerender(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(lastSurface().hideStartup).toBe(false);
	});

	it("waits for the chat's first read before choosing between setup and chat", () => {
		state.last = { isSuccess: false, isPending: true, data: null } as typeof state.last;
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByTestId("setup")).not.toBeInTheDocument();
		expect(surface).not.toHaveBeenCalled();
		expect(screen.getByRole("status")).toHaveTextContent("Loading bot…");
	});

	it("goes back where the user was when the bot is gone, with no loading or error line", () => {
		state.bot = undefined;
		state.error = { code: "BOT_NOT_FOUND", message: "Bot not found" };
		const { container } = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(leaveBot).toHaveBeenCalledTimes(1);
		expect(container).toBeEmptyDOMElement();
	});




	it("opens and closes the details from the header button, not from the name", async () => {
		const onPanelOpenChange = vi.fn();
		const { rerender } = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={onPanelOpenChange} />);
		await userEvent.click(screen.getByRole("heading", { name: "Release bot" }));
		expect(onPanelOpenChange).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Bot details" }));
		expect(onPanelOpenChange).toHaveBeenLastCalledWith(true);
		rerender(<BotChatView botId="b1" panelOpen onPanelOpenChange={onPanelOpenChange} />);
		expect(screen.getByTestId("panel")).toHaveTextContent("Release bot");
		await userEvent.click(screen.getByRole("button", { name: "Bot details" }));
		expect(onPanelOpenChange).toHaveBeenLastCalledWith(false);
	});

	it("renders nothing and goes home while the Bots Experience is off", () => {
		state.enabled = false;
		const { container } = render(<BotChatView botId="b1" panelOpen onPanelOpenChange={vi.fn()} />);
		expect(container).toBeEmptyDOMElement();
		expect(navigate).toHaveBeenCalledWith({ to: "/" });
	});

	it("waits for settings before leaving", () => {
		state.enabled = false;
		state.settings = undefined;
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(navigate).not.toHaveBeenCalled();
	});

	it("says so when the bot has no home session", () => {
		state.bot = { ...bot, homeSessionId: undefined };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByRole("alert")).toBeInTheDocument();
		expect(surface).not.toHaveBeenCalled();
	});

	it("reads a project's orchestrator only once its chat shows", () => {
		const updatedAt = "2026-11-02T00:00:00Z";
		state.home = { id: "ao-1", updatedAt };
		useSessionReadStore.setState({ baseline: 0, readAt: {} });
		const page = (homeSessionId?: string) => (
			<BotOpsProvider ops={{ sessions: { isLoading: false, failed: false } } as BotOps}>
				<BotChatSurface bot={{ ...bot, orchestrator: true, homeSessionId }} noHome={<p>switching</p>} panelOpen={false} onPanelOpenChange={vi.fn()} />
			</BotOpsProvider>
		);
		const { rerender } = render(page());
		expect(screen.getByText("switching")).toBeInTheDocument();
		expect(useSessionReadStore.getState().readAt).toEqual({});

		rerender(page("ao-1"));
		expect(screen.getByTestId("chat")).toHaveTextContent("ao-1");
		expect(useSessionReadStore.getState().readAt).toEqual({ ":ao-1": Date.parse(updatedAt) });
	});

	it("has no settings button in the top bar", () => {
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByRole("button", { name: "Bot settings" })).not.toBeInTheDocument();
	});

	// The bot settings button is off for now.
	it.skip("opens the bot's settings from the top bar gear, which hides while setup is open", async () => {
		const { unmount } = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByTestId("bot-settings")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Bot settings" }));
		expect(screen.getByTestId("bot-settings")).toBeInTheDocument();
		unmount();
		state.bot = { ...bot, repos: [] };
		state.last = { isSuccess: true, data: null };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByRole("button", { name: "Bot settings" })).not.toBeInTheDocument();
	});

	describe("with the modular sidebar on", () => {
		const worker = (id: string) => ({ id, projectId: "p1", kind: "worker", status: "working", activity: { state: "active", lastActivityAt: "2026-11-01T00:00:00Z" }, isTerminated: false, createdAt: "2026-11-01T00:00:00Z", updatedAt: "2026-11-01T00:00:00Z" });
		// A new callback on each render, as the route passes one, so a rerender reaches the page past the compiler's memo.
		const page = (onPanelOpenChange: (open: boolean) => void, botId: string, panelOpen: boolean) => (
			<BotChatView botId={botId} panelOpen={panelOpen} onPanelOpenChange={(open) => onPanelOpenChange(open)} />
		);
		beforeEach(() => {
			inspector.mockReset();
			overview.mockReset();
			useUiStore.setState({ developerMode: true, modularSidebar: true, inspectorSessions: {}, isQuickDetailsOpen: true });
		});

		it("opens the home session's inspector, its Summary named after the bot and led by the bot's panel", () => {
			render(<BotChatView botId="b1" panelOpen onPanelOpenChange={vi.fn()} />);
			expect(inspector).toHaveBeenLastCalledWith(expect.objectContaining({
				orchestrator: true,
				session: expect.objectContaining({ id: "home-1" }),
				summaryTab: expect.objectContaining({ label: "Release bot" }),
			}));
			// SessionInspector draws the lead on top of Summary (SessionInspector.test).
			const { lead } = (inspector.mock.lastCall?.[0] as { summaryTab: { lead: React.ReactElement<{ bot: { id: string } }> } }).summaryTab;
			expect(lead.type).toBe(BotPanel);
			expect(lead.props.bot.id).toBe("b1");
			expect(useUiStore.getState().inspectorSessions["home-1"]?.isOpen).toBe(true);
			// The rail is open, so the overview card is not.
			expect(screen.queryByTestId("overview")).not.toBeInTheDocument();
		});

		it("shows the overview card while the panel is closed, headed by the bot, its rows opening the panel on their tab", async () => {
			state.sessions = [worker("w1"), worker("w2")];
			const onPanelOpenChange = vi.fn();
			render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={onPanelOpenChange} />);
			expect(overview).toHaveBeenLastCalledWith(expect.objectContaining({
				heading: expect.objectContaining({ label: "Release bot" }),
				orchestrator: true,
				botSessions: [expect.objectContaining({ id: "w1" }), expect.objectContaining({ id: "w2" })],
				subagentsAvailable: false,
			}));
			await userEvent.click(within(screen.getByTestId("overview")).getByRole("button", { name: "open Browser" }));
			expect(useUiStore.getState().inspectorSessions["home-1"]?.view).toBe("browser");
			expect(onPanelOpenChange).toHaveBeenLastCalledWith(true);
		});

		it("closes the page's panel when the inspector closes itself, as when its last tab closes", () => {
			const onPanelOpenChange = vi.fn();
			render(<BotChatView botId="b1" panelOpen onPanelOpenChange={onPanelOpenChange} />);
			expect(onPanelOpenChange).not.toHaveBeenCalled();
			act(() => useUiStore.getState().setInspectorOpen("home-1", false));
			expect(onPanelOpenChange).toHaveBeenLastCalledWith(false);
		});

		it("hands the chat the rail's Subagents and Side chat tabs, which its subagents and /btw open", () => {
			state.home = { id: "home-1", mode: "chat" };
			const onPanelOpenChange = vi.fn();
			const view = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={onPanelOpenChange} />);
			const chat = () => surface.mock.lastCall?.[0] as { subagentContainer?: HTMLDivElement | null; sideChatContainer?: HTMLDivElement | null; onRevealSubagents?: () => void };
			// No box until a tab draws one.
			expect(chat().subagentContainer).toBeNull();
			expect(chat().sideChatContainer).toBeNull();
			act(() => chat().onRevealSubagents?.());
			expect(useUiStore.getState().inspectorSessions["home-1"]?.view).toBe("subagents");
			expect(onPanelOpenChange).toHaveBeenLastCalledWith(true);

			// /btw opens Side chat through the store, as on a session's page.
			onPanelOpenChange.mockClear();
			act(() => {
				useUiStore.getState().setInspectorView("home-1", "sideChat");
				useUiStore.getState().setInspectorOpen("home-1", true);
			});
			expect(onPanelOpenChange).toHaveBeenLastCalledWith(true);
			view.rerender(<BotChatView botId="b1" panelOpen onPanelOpenChange={onPanelOpenChange} />);
			act(() => useUiStore.getState().setSubagentsAvailable("home-1", true));
			expect(inspector).toHaveBeenLastCalledWith(expect.objectContaining({ view: "sideChat" }));
			expect(chat().sideChatContainer).toBeInstanceOf(HTMLDivElement);
			expect(chat().subagentContainer).toBeInstanceOf(HTMLDivElement);
		});

		it("starts each bot's page afresh, so going back to a bot neither reopens its panel nor repeats an artifact open", () => {
			// A session to list, so the overview card shows.
			state.sessions = [worker("w1")];
			state.bots = { b2: { ...bot, id: "b2", name: "Docs bot", homeSessionId: "home-2" } };
			state.homes = { "home-2": { id: "home-2" } };
			const onPanelOpenChange = vi.fn();
			const lastInspector = () => inspector.mock.lastCall?.[0] as { artifactRequest: { key: number; path: string } | null; onOpenArtifact: (target: { path: string }) => void };
			const view = render(page(onPanelOpenChange, "b1", true));
			act(() => lastInspector().onOpenArtifact({ path: "notes.md" }));
			const first = lastInspector().artifactRequest;
			expect(first?.path).toBe("notes.md");
			onPanelOpenChange.mockClear();

			// The sidebar opens another bot, then this one again, without ?panel.
			view.rerender(page(onPanelOpenChange, "b2", false));
			view.rerender(page(onPanelOpenChange, "b1", false));
			expect(onPanelOpenChange).not.toHaveBeenCalled();
			expect(useUiStore.getState().inspectorSessions["home-1"]?.isOpen).toBe(false);

			// The same file opened again is a new request, so the Artifacts view acts on it.
			act(() => (overview.mock.lastCall?.[0] as { onOpenArtifact: (target: { path: string }) => void }).onOpenArtifact({ path: "notes.md" }));
			view.rerender(page(onPanelOpenChange, "b1", true));
			expect(lastInspector().artifactRequest?.key).toBeGreaterThan(first?.key ?? Infinity);
		});

		it("leaves the panel as the page has it when the home session is read late or replaced, and opens Browser only for a new preview", () => {
			// Open on the last visit; the page comes back without ?panel.
			useUiStore.getState().setInspectorOpen("home-1", true);
			state.home = undefined;
			state.homeLoading = true;
			const onPanelOpenChange = vi.fn();
			const view = render(page(onPanelOpenChange, "b1", false));
			state.home = { id: "home-1" };
			state.homeLoading = false;
			view.rerender(page(onPanelOpenChange, "b1", false));
			expect(screen.getByTestId("chat")).toHaveTextContent("home-1");
			expect(onPanelOpenChange).not.toHaveBeenCalled();

			// A new home session, already showing a preview, while the panel is open.
			view.rerender(page(onPanelOpenChange, "b1", true));
			state.bot = { ...bot, homeSessionId: "home-3" };
			state.homes = { "home-3": { id: "home-3", previewUrl: "http://localhost:5173" } };
			view.rerender(page(onPanelOpenChange, "b1", true));
			expect(inspector).toHaveBeenLastCalledWith(expect.objectContaining({ session: expect.objectContaining({ id: "home-3" }) }));
			expect(onPanelOpenChange).not.toHaveBeenCalled();
			expect(useUiStore.getState().inspectorSessions["home-3"]).toEqual(expect.objectContaining({ isOpen: true, view: "summary" }));

			// A preview that arrives while the page is open brings Browser up.
			state.homes = { "home-3": { id: "home-3", previewUrl: "http://localhost:5174" } };
			view.rerender(page(onPanelOpenChange, "b1", true));
			expect(useUiStore.getState().inspectorSessions["home-3"]?.view).toBe("browser");
		});

		it("keeps the bot panel alone, with no overview card, while the modular sidebar is off", () => {
			useUiStore.setState({ modularSidebar: false });
			render(<BotChatView botId="b1" panelOpen onPanelOpenChange={vi.fn()} />);
			expect(inspector).not.toHaveBeenCalled();
			expect(screen.getByRole("complementary", { name: "Bot details" })).toBeInTheDocument();
			const props = surface.mock.lastCall?.[0] as { onRevealSubagents?: () => void };
			expect(props.onRevealSubagents).toBeUndefined();
		});
	});
});
