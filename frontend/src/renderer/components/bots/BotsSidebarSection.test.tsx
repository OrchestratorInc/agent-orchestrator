import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { navigate, state, start, lastMessages } = vi.hoisted(() => ({
	navigate: vi.fn(),
	state: { enabled: true, pathname: "/", mode: "v1", bots: [] as unknown[] },
	start: vi.fn(),
	lastMessages: {} as Record<string, unknown>,
}));

vi.mock("@tanstack/react-router", () => ({
	useNavigate: () => navigate,
	useRouterState: ({ select }: { select: (state: { location: { pathname: string } }) => unknown }) =>
		select({ location: { pathname: state.pathname } }),
}));
vi.mock("../../hooks/useBotsExperience", () => ({ useBotsExperience: () => state.enabled }));
vi.mock("../../hooks/useOrchestratorMode", () => ({ useOrchestratorMode: () => state.mode }));
vi.mock("../../hooks/useBotCreation", () => ({ useStartBotCreation: () => ({ start }) }));
vi.mock("../../hooks/useBots", () => ({
	useBots: () => ({ data: state.bots }),
	useBotLastMessage: (homeSessionId?: string) => ({ data: homeSessionId ? lastMessages[homeSessionId] ?? null : null }),
	useUpdateBot: () => ({ mutate: vi.fn(), isPending: false, error: null }),
	useSetBotObjective: () => ({ mutate: vi.fn(), isPending: false, error: null }),
}));
vi.mock("../../hooks/useWorkspaceQuery", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useWorkspaceQuery")>()),
	useWorkspaceQuery: () => ({ data: [{ id: "ao", name: "ao", path: "", sessions: [], identity: { name: "Ops", color: "blue" } }] }),
}));
vi.mock("./DeleteBotDialog", () => ({
	DeleteBotDialog: ({ bot, open }: { bot: { name: string }; open: boolean }) =>
		open ? <div role="dialog">Delete {bot.name}?</div> : null,
}));

import { useBotPendingStore } from "../../stores/bot-pending-store";
import { TooltipProvider } from "../ui/tooltip";
import type { WorkspaceSummary } from "../../types/workspace";
import { BotsSidebarRail, BotsSidebarSection, type BotsSectionHeaderProps } from "./BotsSidebarSection";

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
		state.mode = "v1";
		state.bots = [];
		useBotPendingStore.setState({ deleting: {} });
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

	it("shows a bot being deleted as Deleting…, with no way to open it or its menu", () => {
		state.bots = [bot({}), bot({ id: "b2", name: "Docs bot", homeSessionId: "home-2" })];
		useBotPendingStore.setState({ deleting: { b1: true } });
		renderSection();
		expect(screen.getByLabelText("Bot 1: Deleting…")).toHaveAttribute("aria-busy", "true");
		expect(screen.queryByRole("button", { name: "Open Bot 1" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: "Bot actions for Bot 1" })).not.toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Open Docs bot" })).toBeInTheDocument();
	});

	it("shows self-hosted machines' orchestrators in the V2 rail, each opening on its machine", async () => {
		state.mode = "v2";
		const remote = { id: "ao", hostId: "box-b", name: "ao", path: "", sessions: [], identity: { name: "Release", color: "green" } } as unknown as WorkspaceSummary;
		const local = { id: "ao", name: "ao", path: "", sessions: [], identity: { name: "Ops", color: "blue" } } as unknown as WorkspaceSummary;
		render(<BotsSidebarRail workspaces={[local]} remoteWorkspaces={[remote]} renderBot={({ bot: shown, open }) => <button key={shown.id} type="button" onClick={open}>{shown.name}</button>} />);
		expect(screen.getByRole("button", { name: "Ops" })).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Release" }));
		expect(navigate).toHaveBeenCalledWith({ to: "/orchestrators/$orchestratorId", params: { orchestratorId: "ao" }, search: { host: "box-b" } });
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
