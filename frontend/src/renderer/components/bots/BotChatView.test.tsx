import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";

const { state, navigate, surface, update, setSidebarOpen } = vi.hoisted(() => ({
	state: {
		enabled: true,
		settings: {} as object | undefined,
		bot: undefined as Bot | undefined,
		home: undefined as object | undefined,
		last: { isSuccess: true, data: { text: "Started 2 sessions.", fromUser: false } } as { isSuccess: boolean; data: object | null },
		sessions: [] as object[],
	},
	navigate: vi.fn(),
	surface: vi.fn(),
	update: vi.fn(),
	setSidebarOpen: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));
vi.mock("../../hooks/useBotsExperience", () => ({ useBotsExperience: () => state.enabled }));
vi.mock("../../hooks/useSettings", () => ({ useSettings: () => ({ settings: state.settings }) }));
vi.mock("../../hooks/useBots", () => ({
	useBot: (id?: string) => ({ data: id ? state.bot : undefined, isLoading: false, error: null }),
	useBotLastMessage: () => state.last,
	useBotSessions: () => ({ data: state.sessions }),
	useUpdateBot: () => ({ mutate: update, isPending: false }),
}));
vi.mock("../ui/sidebar", () => ({ useSidebar: () => ({ open: true, setOpen: setSidebarOpen }) }));
vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceSession: () => ({ data: state.home }) }));
vi.mock("../chat/SessionChatSurface", () => ({
	SessionChatSurface: (props: { session: { id: string } }) => {
		surface(props);
		return <div data-testid="chat">{props.session.id}</div>;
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
vi.mock("./BotOverviewCard", async (importOriginal) => ({
	botOverviewHasContent: (await importOriginal<typeof import("./BotOverviewCard")>()).botOverviewHasContent,
	BotOverviewCard: ({ onOpen }: { onOpen: (section: string) => void }) => <button type="button" onClick={() => onOpen("repos")}>overview</button>,
}));
vi.mock("./BotLookPopover", () => ({ BotLookPopover: () => <span>look</span> }));
vi.mock("./BotRepoTray", () => ({ BotRepoTray: () => <span>tray</span> }));

import { isBotChatItemVisible } from "../../lib/bot-chat";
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

type SurfaceProps = { welcomeHeading?: string; welcomePrompts?: boolean; composerTray?: unknown; onMessageSent?: (text: string) => void };
const lastSurface = () => surface.mock.lastCall?.[0] as SurfaceProps;

describe("BotChatView", () => {
	beforeEach(() => {
		navigate.mockReset();
		surface.mockReset();
		update.mockReset();
		setSidebarOpen.mockReset();
		state.enabled = true;
		state.settings = {};
		state.bot = bot;
		state.home = { id: "home-1" };
		state.last = { isSuccess: true, data: { text: "Started 2 sessions.", fromUser: false } };
		state.sessions = [];
	});

	it("shows no overview card or button while there is nothing to sum up", () => {
		state.bot = { ...bot, repos: [], objective: "" };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.queryByRole("button", { name: "overview" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Hide overview" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Bot details" })).toBeInTheDocument();
	});

	it("shows the home session's chat under the bot's mascot, name and repos, filtered by origin, with the overview card", () => {
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(screen.getByRole("heading", { name: "Release bot" })).toBeInTheDocument();
		expect(screen.getByText("web, api")).toBeInTheDocument();
		expect(screen.getByTestId("chat")).toHaveTextContent("home-1");
		expect(surface).toHaveBeenLastCalledWith(expect.objectContaining({ itemFilter: isBotChatItemVisible }));
		expect(screen.getByRole("button", { name: "overview" })).toBeInTheDocument();
		expect(screen.queryByTestId("panel")).not.toBeInTheDocument();
	});

	it("gives the empty chat the bot's page: its question, no sample prompts and the repo tray", () => {
		state.last = { isSuccess: true, data: null };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(lastSurface()).toMatchObject({ welcomeHeading: "What should this bot take on?", welcomePrompts: false });
		expect(lastSurface().composerTray).toBeTruthy();
		expect(screen.queryByRole("button", { name: "overview" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Hide overview" })).not.toBeInTheDocument();
	});

	it("keeps the first message as the objective when the bot has none, and leaves the page", () => {
		state.last = { isSuccess: true, data: null };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		expect(setSidebarOpen).toHaveBeenLastCalledWith(false);
		act(() => lastSurface().onMessageSent?.("  Keep CI green  "));
		expect(update).toHaveBeenCalledWith({ botId: "b1", objective: "Keep CI green" });
		expect(screen.getByRole("button", { name: "overview" })).toBeInTheDocument();
		expect(setSidebarOpen).toHaveBeenLastCalledWith(true);
	});

	it("leaves an existing objective alone", () => {
		state.bot = { ...bot, objective: "Ship releases" };
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		act(() => lastSurface().onMessageSent?.("Also triage issues"));
		expect(update).not.toHaveBeenCalled();
	});

	it("hides and shows the overview card from the header", async () => {
		render(<BotChatView botId="b1" panelOpen={false} onPanelOpenChange={vi.fn()} />);
		await userEvent.click(screen.getByRole("button", { name: "Hide overview" }));
		expect(screen.queryByRole("button", { name: "overview" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Show overview" }));
		expect(screen.getByRole("button", { name: "overview" })).toBeInTheDocument();
	});

	it("opens the details from the header button or at a section from the card, not from the name", async () => {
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
});
