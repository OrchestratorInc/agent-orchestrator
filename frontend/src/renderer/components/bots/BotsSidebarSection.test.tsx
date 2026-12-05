import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate, state, start, lastMessages } = vi.hoisted(() => ({
	navigate: vi.fn(),
	state: { enabled: true, pathname: "/", bots: [] as unknown[] },
	start: vi.fn(),
	lastMessages: {} as Record<string, unknown>,
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => navigate,
	useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) =>
		select({ location: { pathname: state.pathname } }),
}));
vi.mock("../../hooks/useBotsExperience", () => ({ useBotsExperience: () => state.enabled }));
vi.mock("../../hooks/useBotCreation", () => ({ useStartBotCreation: () => ({ start }) }));
vi.mock("../../hooks/useBots", () => ({
	useBots: () => ({ data: state.bots }),
	useBotLastMessage: (homeSessionId?: string) => ({ data: homeSessionId ? lastMessages[homeSessionId] ?? null : null }),
}));
vi.mock("./DeleteBotDialog", () => ({
	DeleteBotDialog: ({ bot, open }: { bot: { name: string }; open: boolean }) =>
		open ? <div role="dialog">Delete {bot.name}?</div> : null,
}));

import { useBotPendingStore } from "../../stores/bot-pending-store";
import { TooltipProvider } from "../ui/tooltip";
import { BotsSidebarSection, type BotsSectionHeaderProps } from "./BotsSidebarSection";

const bot = (over: object) => ({ id: "b1", name: "Bot 1", color: "teal", homeSessionId: "home-1", repos: [], ...over });

function Header({ label, open, onToggle, trailing }: BotsSectionHeaderProps) {
	return (
		<div>
			<button type="button" aria-expanded={open} onClick={onToggle}>{label}</button>
			{trailing}
		</div>
	);
}

const section = () => (
	<TooltipProvider>
		<BotsSidebarSection renderHeader={(header) => <Header {...header} />} />
	</TooltipProvider>
);
const renderSection = () => render(section());

describe("BotsSidebarSection", () => {
	beforeEach(() => {
		navigate.mockReset();
		start.mockReset();
		window.localStorage.clear();
		state.enabled = true;
		state.pathname = "/";
		state.bots = [];
		useBotPendingStore.setState({ creating: [], deleting: {} });
		for (const key of Object.keys(lastMessages)) delete lastMessages[key];
	});

	it("renders nothing while Bots Experience is off", () => {
		state.bots = [bot({})];
		state.enabled = false;
		const { container } = renderSection();
		expect(container).toBeEmptyDOMElement();
	});

	it("lists each bot by face and name only, with no chat line or time, and opens its chat", async () => {
		state.bots = [bot({}), bot({ id: "b2", name: "Docs bot", homeSessionId: "home-2" })];
		lastMessages["home-1"] = { text: "Started a worker for the login bug.", at: new Date().toISOString(), fromUser: false };
		lastMessages["home-2"] = { text: "Update the README", at: new Date().toISOString(), fromUser: true };
		renderSection();
		expect(screen.queryByText("Started a worker for the login bug.")).not.toBeInTheDocument();
		expect(screen.queryByText("You: Update the README")).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Open Docs bot" }));
		expect(navigate).toHaveBeenCalledWith({ to: "/bots/$botId", params: { botId: "b2" } });
	});

	it("marks the bot whose chat is open", () => {
		state.bots = [bot({}), bot({ id: "b2", name: "Docs bot" })];
		state.pathname = "/bots/b2";
		renderSection();
		expect(screen.getByRole("button", { name: "Open Docs bot" })).toHaveAttribute("aria-current", "page");
		expect(screen.getByRole("button", { name: "Open Bot 1" })).not.toHaveAttribute("aria-current");
	});

	it("starts a new bot from the header's +", async () => {
		renderSection();
		await userEvent.click(screen.getByRole("button", { name: "New bot" }));
		expect(start).toHaveBeenCalledTimes(1);
	});

	it("shows a Creating… row for each bot on its way in, and + stays available for another", async () => {
		state.bots = [bot({})];
		useBotPendingStore.setState({ creating: [{ key: "k2", name: "Bot 2", color: "orange" }, { key: "k3", name: "Bot 3", color: "yellow" }] });
		renderSection();
		expect(screen.getByLabelText("Bot 2: Creating…")).toHaveAttribute("aria-busy", "true");
		expect(screen.getByLabelText("Bot 3: Creating…")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Open Bot 2" })).not.toBeInTheDocument();
		const plus = screen.getByRole("button", { name: "New bot" });
		expect(plus).toBeEnabled();
		await userEvent.click(plus);
		expect(start).toHaveBeenCalledTimes(1);
	});

	it("shows the first bot's Creating… row before the list has any bot", () => {
		useBotPendingStore.setState({ creating: [{ key: "k1", name: "Bot 1", color: "blue" }] });
		renderSection();
		expect(screen.getByLabelText("Bot 1: Creating…")).toBeInTheDocument();
	});

	it("shows a bot being deleted as Deleting…, with no way to open it or its menu", () => {
		state.bots = [bot({}), bot({ id: "b2", name: "Docs bot", homeSessionId: "home-2" })];
		useBotPendingStore.setState({ deleting: { b1: true } });
		renderSection();
		expect(screen.getByLabelText("Bot 1: Deleting…")).toHaveAttribute("aria-busy", "true");
		expect(screen.queryByRole("button", { name: "Open Bot 1" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Bot actions for Bot 1" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open Docs bot" })).toBeInTheDocument();
	});

	it("collapses and remembers it", async () => {
		state.bots = [bot({})];
		renderSection();
		await userEvent.click(screen.getByRole("button", { name: "Bots" }));
		expect(screen.queryByRole("button", { name: "Open Bot 1" })).not.toBeInTheDocument();
		expect(window.localStorage.getItem("ao.sidebar.bots-open")).toBe("false");
	});

	it("deletes a bot from its row's ⋮ menu, as a project row does", async () => {
		state.bots = [bot({})];
		renderSection();
		await userEvent.click(screen.getByRole("button", { name: "Bot actions for Bot 1" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Delete bot" }));
		expect(screen.getByRole("dialog")).toHaveTextContent("Delete Bot 1?");
	});

	it("deletes a bot from its row's right-click menu", async () => {
		state.bots = [bot({})];
		renderSection();
		fireEvent.contextMenu(screen.getByRole("button", { name: "Open Bot 1" }));
		await userEvent.click(await screen.findByRole("menuitem", { name: "Delete bot" }));
		expect(screen.getByRole("dialog")).toHaveTextContent("Delete Bot 1?");
	});
});
