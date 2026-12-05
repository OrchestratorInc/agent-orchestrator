import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";

const { state, navigate, surface, update, leaveBot } = vi.hoisted(() => ({
	state: {
		enabled: true,
		settings: {} as object | undefined,
		bot: undefined as Bot | undefined,
		error: null as object | null,
		home: undefined as object | undefined,
		last: { isSuccess: true, data: { text: "Started 2 sessions.", fromUser: false } } as { isSuccess: boolean; isPending?: boolean; data: object | null },
		sessions: [] as object[],
	},
	navigate: vi.fn(),
	surface: vi.fn(),
	update: vi.fn(),
	leaveBot: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useBotsExperience", () => ({ useBotsExperience: () => state.enabled }));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: state.settings }) }));
vi.mock("../../hooks/useBotReturnPlace", () => ({ useLeaveBot: () => leaveBot }));
vi.mock("../../hooks/useBots", async (importOriginal) => ({
	isBotNotFound: (await importOriginal<typeof import("../../hooks/useBots")>()).isBotNotFound,
	useBot: (id?: string) => ({ data: id ? state.bot : undefined, isLoading: false, error: state.error }),
	useBotLastMessage: () => state.last,
	useBotSessions: () => ({ data: state.sessions }),
	useUpdateBot: () => ({ mutate: update, isPending: false }),
}));
vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceSession: () => ({ data: state.home }) }));
vi.mock("./BotSettingsDialog", () => ({
	BotSettingsDialog: ({ open }: { open: boolean }) => (open ? <div data-testid="bot-settings" /> : null),
}));
vi.mock("../chat/SessionChatSurface", () => ({
	SessionChatSurface: (props: { session: { id: string }; timelineStart?: React.ReactNode }) => {
		surface(props);
		return <div data-testid="chat">{props.session.id}{props.timelineStart}</div>;
	},
}));
vi.mock("../PageTopbar", () => ({
	noDragStyle: undefined,
	PageTopbar: ({ lead, actions }: { lead: React.ReactNode; actions: React.ReactNode }) => <header>{lead}{actions}</header>,
}));
vi.mock("../SessionInspectorRail", async (importOriginal) => ({
	...(await importOriginal<typeof import("../SessionInspectorRail")>()),
	SessionInspectorRail: ({ isOpen, children }: { isOpen: boolean; children: React.ReactNode }) => (isOpen ? <div data-testid="rail">{children}</div> : null),
}));
vi.mock("./BotPanel", () => ({ BotPanel: ({ bot, focus }: { bot: Bot; focus?: string }) => <div data-testid="panel">{bot.name} {focus}</div> }));
vi.mock("./BotOverviewCard", () => ({
	BotOverviewCard: ({ onOpen }: { onOpen: (section: string) => void }) => <button type="button" onClick={() => onOpen("repos")}>overview</button>,
}));
vi.mock("./BotSetup", () => ({
	BotSetup: ({ onRecord }: { onRecord: (record: object) => void }) => (
		<div data-testid="setup">
			<button type="button" onClick={() => onRecord({ repos: { names: ["web"] }, done: true })}>finish setup</button>
		</div>
	),
	BotSetupGreeting: () => <p data-testid="greeting" />,
	BotSetupRecords: () => <ol data-testid="records" />,
	BotSetupReady: () => <p data-testid="ready" />,
}));
vi.mock("./BotLookPopover", () => ({ BotLookPopover: () => <span>look</span> }));
vi.mock("./BotRepoTray", () => ({ BotRepoTray: () => <span>tray</span> }));

import { isBotChatItemVisible } from "../../lib/bot-chat";
import { resetBotSetupCache } from "../../lib/bot-setup";
import { BotChatView } from "./BotChatView";

const bot: Bot = {
	id: "b1",
	name: "Release bot",
	color: "teal",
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

type SurfaceProps = { welcomeHeading?: string; welcomePrompts?: boolean; composerTray?: unknown; timelineStart?: unknown; openDocked?: boolean; composerLockedPlaceholder?: string };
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
		state.home = { id: "home-1" };
		state.last = { isSuccess: true, data: { text: "Started 2 sessions.", fromUser: false } };
		state.sessions = [];
		window.localStorage.clear();
		resetBotSetupCache();
	});

	// The overview box is off for now.
	it.skip("shows the overview card on a set-up bot even with no repos, for its prompt to add one", () => {
		state.bot = { ...bot, repos: [] };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByRole("button", { name: "overview" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Hide overview" })).toBeInTheDocument();
	});

	it("shows the home session's chat under the bot's mascot and name (no repos), filtered by origin, with no overview card", () => {
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByRole("heading", { name: "Release bot" })).toBeInTheDocument();
		expect(screen.queryByText("web, api")).not.toBeInTheDocument();
		expect(screen.getByTestId("chat")).toHaveTextContent("home-1");
		expect(surface).toHaveBeenLastCalledWith(expect.objectContaining({ itemFilter: isBotChatItemVisible }));
		expect(screen.queryByRole("button", { name: "overview" })).not.toBeInTheDocument();
		expect(screen.queryByTestId("panel")).not.toBeInTheDocument();
	});

	it("asks a new bot's setup inside its chat, docked, with nothing to send until it is answered", () => {
		// A new bot: no messages and no repos yet.
		state.bot = { ...bot, repos: [] };
		state.last = { isSuccess: true, data: null };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("setup"));
		expect(lastSurface()).toMatchObject({ openDocked: true, composerLockedPlaceholder: "Answer the setup questions first" });
		expect(screen.queryByRole("button", { name: "overview" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Hide overview" })).not.toBeInTheDocument();
		expect(JSON.parse(window.localStorage.getItem("ao.bots.setup.b1") ?? "null")).toEqual({});
	});

	it("asks at once, without the chat's Setting up session row, while the session is still starting", () => {
		// A new bot: no messages and no repos yet.
		state.bot = { ...bot, repos: [] };
		state.last = { isSuccess: true, data: null };
		state.home = { id: "home-1", provisionState: "provisioning" };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("setup"));
		// The startup row is hidden by its data hook; a failed start is not hidden.
		expect(screen.getByTestId("chat").parentElement?.className).toContain("[&_[data-live-startup]]:hidden");
	});

	it("shows the chat's startup row again once the bot has a message", () => {
		state.home = { id: "home-1", provisionState: "provisioning" };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("chat").parentElement?.className).not.toContain("data-live-startup");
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
		expect(lastSurface()).toMatchObject({ openDocked: true });
		expect(lastSurface().composerLockedPlaceholder).toBeUndefined();
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("greeting"));
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("records"));
		// No repos yet, so the bot does not say it is ready.
		expect(screen.queryByTestId("ready")).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "overview" })).not.toBeInTheDocument();
	});

	it("says let's get started under the answers once the bot has repos", async () => {
		state.bot = { ...bot, repos: [] };
		state.last = { isSuccess: true, data: null };
		const { rerender } = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "finish setup" }));
		state.bot = { ...bot, repos: [{ id: "r1", name: "web", path: "/code/web", addedAt: "2026-12-04T00:00:00Z", setup: {} }] };
		rerender(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByTestId("chat")).toContainElement(screen.getByTestId("ready"));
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

	// The overview box is off for now.
	it.skip("hides and shows the overview card from the header", async () => {
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "Hide overview" }));
		expect(screen.queryByRole("button", { name: "overview" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Show overview" }));
		expect(screen.getByRole("button", { name: "overview" })).toBeInTheDocument();
	});

	// The overview box is off for now.
	it.skip("keeps the overview card hidden after a reload once hidden", async () => {
		const { unmount } = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "Hide overview" }));
		unmount();
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByRole("button", { name: "overview" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Show overview" })).toBeInTheDocument();
	});

	// The overview box is off for now.
	it.skip("opens the details from the header button or at a section from the card, not from the name", async () => {
		const onPanelOpenChange = vi.fn();
		const { rerender } = render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={onPanelOpenChange} />);
		await userEvent.click(screen.getByRole("heading", { name: "Release bot" }));
		expect(onPanelOpenChange).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "overview" }));
		expect(onPanelOpenChange).toHaveBeenLastCalledWith(true);
		rerender(<BotChatView botId="b1" panelOpen onPanelOpenChange={onPanelOpenChange} />);
		expect(screen.getByTestId("panel")).toHaveTextContent("Release bot repos");
		expect(screen.queryByRole("button", { name: "overview" })).not.toBeInTheDocument();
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

});
