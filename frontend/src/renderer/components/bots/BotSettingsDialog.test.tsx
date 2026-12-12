import { fireEvent, render as renderRaw, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";

const { update, setObjective } = vi.hoisted(() => ({ update: vi.fn(), setObjective: vi.fn() }));

vi.mock("../../hooks/useBots", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useBots")>()),
	useUpdateBot: () => ({ mutate: update, isPending: false, error: null }),
	useSetBotObjective: () => ({ mutate: setObjective, isPending: false, error: null }),
}));
vi.mock("./BotPanel", () => ({ BotReposSection: () => <p>repos card</p> }));
vi.mock("./DeleteBotDialog", () => ({
	DeleteBotDialog: ({ open }: { open: boolean }) => (open ? <p>delete confirm</p> : null),
}));

import { TooltipProvider } from "../ui/tooltip";
import { useUiStore } from "../../stores/ui-store";
import { BotSettingsDialog } from "./BotSettingsDialog";

const render = (ui: ReactElement) => renderRaw(<TooltipProvider>{ui}</TooltipProvider>);

const bot: Bot = {
	id: "b1",
	name: "Bot 2",
	color: "blue",
	objective: "Ship it",
	runtime: "local",
	homeSessionId: "home-1",
	settings: { version: 1, orchestrator: { agent: "codex" } },
	repos: [],
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-01T00:00:00Z",
};

const section = (name: string) => userEvent.click(screen.getByRole("navigation").querySelector(`button:nth-of-type(${["General", "Objective", "Repos", "Pull requests", "Approvals"].indexOf(name) + 1})`) as HTMLElement);

describe("BotSettingsDialog", () => {
	beforeEach(() => {
		update.mockReset();
		setObjective.mockReset();
	});

	it("opens on General with the name and the agent, and no look or role", () => {
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		expect(screen.getByRole("heading", { name: "General" })).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Bot 2");
		expect(screen.getByText("Codex")).toBeInTheDocument();
		expect(screen.queryByText(/Look|Role/)).not.toBeInTheDocument();
		expect(screen.getAllByRole("button").filter((button) => button.closest("nav")).map((button) => button.textContent)).toEqual(["General", "Objective", "Repos", "Pull requests", "Approvals"]);
	});

	it("sets this bot's chat style on General, Bubbles until Full chat is chosen", async () => {
		window.localStorage.clear();
		useUiStore.setState({ botChatStyles: {} });
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		const menu = screen.getByRole("button", { name: "Chat style" });
		expect(menu).toHaveTextContent("Bubbles");
		await userEvent.click(menu);
		await userEvent.click(await screen.findByRole("menuitem", { name: "Full chat" }));
		expect(useUiStore.getState().botChatStyles).toEqual({ b1: "full" });
		expect(menu).toHaveTextContent("Full chat");
	});

	it("sets this bot's chat style on General, Bubbles until Full chat is chosen", async () => {
		window.localStorage.clear();
		useUiStore.setState({ botChatStyles: {} });
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		const menu = screen.getByRole("button", { name: "Chat style" });
		expect(menu).toHaveTextContent("Bubbles");
		await userEvent.click(menu);
		await userEvent.click(await screen.findByRole("menuitem", { name: "Full chat" }));
		expect(useUiStore.getState().botChatStyles).toEqual({ b1: "full" });
		expect(menu).toHaveTextContent("Full chat");
	});

	it("renames the bot when the name field is left", async () => {
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		const field = screen.getByRole("textbox", { name: "Name" });
		await userEvent.clear(field);
		await userEvent.type(field, "Release bot{Enter}");
		expect(update).toHaveBeenCalledWith({ botId: "b1", name: "Release bot" });
	});

	it("undoes a name edit on Escape without saving it or closing the dialog", async () => {
		const onOpenChange = vi.fn();
		render(<BotSettingsDialog bot={bot} open onOpenChange={onOpenChange} />);
		const field = screen.getByRole("textbox", { name: "Name" });
		await userEvent.clear(field);
		await userEvent.type(field, "Release bot");
		await userEvent.keyboard("{Escape}");
		expect(field).toHaveValue("Bot 2");
		expect(update).not.toHaveBeenCalled();
		expect(onOpenChange).not.toHaveBeenCalled();
	});

	it("closes on Escape when the name is not being edited", async () => {
		const onOpenChange = vi.fn();
		render(<BotSettingsDialog bot={bot} open onOpenChange={onOpenChange} />);
		screen.getByRole("textbox", { name: "Name" }).focus();
		await userEvent.keyboard("{Escape}");
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("shows the objective the bot follows and saves an edit when the field is left", async () => {
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		await section("Objective");
		const field = screen.getByRole("textbox", { name: "Objective" });
		expect(field).toHaveValue("Ship it");
		await userEvent.clear(field);
		await userEvent.type(field, "  Keep CI green  ");
		fireEvent.blur(field);
		expect(setObjective).toHaveBeenCalledWith({ botId: "b1", objective: "Keep CI green" }, expect.anything());
		expect(update).not.toHaveBeenCalled();
	});

	it("keeps an unsaved draft when the bot's objective changes, and follows it when untouched", async () => {
		const { rerender } = render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		await section("Objective");
		const field = screen.getByRole("textbox", { name: "Objective" });
		const changed = (objective: string): Bot => ({ ...bot, objective });
		rerender(<TooltipProvider><BotSettingsDialog bot={changed("Set by the bot")} open onOpenChange={vi.fn()} /></TooltipProvider>);
		expect(field).toHaveValue("Set by the bot");
		await userEvent.type(field, " and mine");
		rerender(<TooltipProvider><BotSettingsDialog bot={changed("Changed again")} open onOpenChange={vi.fn()} /></TooltipProvider>);
		expect(field).toHaveValue("Set by the bot and mine");
		fireEvent.blur(field);
		expect(setObjective).toHaveBeenCalledWith({ botId: "b1", objective: "Set by the bot and mine" }, expect.anything());
	});

	it("puts the objective back instead of saving an empty one", async () => {
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		await section("Objective");
		const field = screen.getByRole("textbox", { name: "Objective" });
		await userEvent.clear(field);
		fireEvent.blur(field);
		expect(setObjective).not.toHaveBeenCalled();
		expect(field).toHaveValue("Ship it");
	});

	it("offers a reset only when the user set their own objective", async () => {
		const { rerender } = render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		await section("Objective");
		expect(screen.queryByRole("button", { name: "Reset to default" })).not.toBeInTheDocument();
		const own: Bot = { ...bot, settings: { ...bot.settings, objective: "Ship it" } };
		rerender(<TooltipProvider><BotSettingsDialog bot={own} open onOpenChange={vi.fn()} /></TooltipProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Reset to default" }));
		expect(setObjective).toHaveBeenCalledWith({ botId: "b1", objective: "" });
	});

	it("lets the user allow the bot to change its objective", async () => {
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		await section("Objective");
		const toggle = screen.getByRole("switch", { name: "Let the bot change its objective" });
		expect(toggle).not.toBeChecked();
		await userEvent.click(toggle);
		expect(update).toHaveBeenCalledWith({ botId: "b1", settings: { version: 1, orchestrator: { agent: "codex" }, objectiveEditable: true } });
	});

	it("saves how many sessions the bot starts before asking", async () => {
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		await section("Approvals");
		const field = screen.getByRole("textbox", { name: "Ask before starting sessions" });
		expect(field).toHaveValue("0");
		await userEvent.clear(field);
		await userEvent.type(field, "3{Enter}");
		expect(update).toHaveBeenCalledWith({ botId: "b1", settings: { version: 1, orchestrator: { agent: "codex" }, askBeforeSessions: 3 } });
	});

	it("saves a sessions count typed just before Escape closes the dialog", async () => {
		const onOpenChange = vi.fn();
		render(<BotSettingsDialog bot={bot} open onOpenChange={onOpenChange} />);
		await section("Approvals");
		const field = screen.getByRole("textbox", { name: "Ask before starting sessions" });
		await userEvent.clear(field);
		await userEvent.type(field, "3");
		await userEvent.keyboard("{Escape}");
		expect(update).toHaveBeenCalledWith({ botId: "b1", settings: { version: 1, orchestrator: { agent: "codex" }, askBeforeSessions: 3 } });
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("saves a sessions count typed just before a click outside closes the dialog", async () => {
		const onOpenChange = vi.fn();
		render(<BotSettingsDialog bot={bot} open onOpenChange={onOpenChange} />);
		await section("Approvals");
		const field = screen.getByRole("textbox", { name: "Ask before starting sessions" });
		await userEvent.clear(field);
		await userEvent.type(field, "4");
		fireEvent.pointerDown(document.querySelector(".dialog-overlay") as Element);
		expect(update).toHaveBeenCalledWith({ botId: "b1", settings: { version: 1, orchestrator: { agent: "codex" }, askBeforeSessions: 4 } });
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("steps the sessions count with the arrow keys and keeps it to digits", async () => {
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		await section("Approvals");
		const field = screen.getByRole("textbox", { name: "Ask before starting sessions" });
		await userEvent.click(field);
		await userEvent.keyboard("{ArrowUp}{ArrowUp}");
		expect(field).toHaveValue("2");
		await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
		expect(field).toHaveValue("0");
		await userEvent.clear(field);
		await userEvent.type(field, "x5");
		expect(field).toHaveValue("5");
	});

	it("shows the repos card under Repos", async () => {
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		await section("Repos");
		expect(screen.getByText("repos card")).toBeInTheDocument();
	});

	it("shows the workers' PR settings with project defaults and saves each into the bot's settings", async () => {
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		await section("Pull requests");
		expect(screen.getByRole("heading", { name: "Pull requests" })).toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "Auto review PRs" })).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Workers request a built-in review" })).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Automatically fix CI failures" })).toBeChecked();
		expect(screen.getByRole("switch", { name: "Automatically fix review comments" })).toBeChecked();

		await userEvent.click(screen.getByRole("switch", { name: "Auto review PRs" }));
		expect(update).toHaveBeenLastCalledWith({ botId: "b1", settings: { ...bot.settings, autoReview: true } });
		await userEvent.click(screen.getByRole("switch", { name: "Automatically fix CI failures" }));
		expect(update).toHaveBeenLastCalledWith({ botId: "b1", settings: { ...bot.settings, autoInjectCI: false } });
	});

	it("closes and asks to confirm before deleting the bot", async () => {
		const onOpenChange = vi.fn();
		render(<BotSettingsDialog bot={bot} open onOpenChange={onOpenChange} />);
		await userEvent.click(screen.getByRole("button", { name: "Delete" }));
		expect(onOpenChange).toHaveBeenCalledWith(false);
		expect(screen.getByText("delete confirm")).toBeInTheDocument();
	});
});
