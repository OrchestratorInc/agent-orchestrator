import { fireEvent, render as renderRaw, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";

const { update } = vi.hoisted(() => ({ update: vi.fn() }));

vi.mock("../../hooks/useBots", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useBots")>()),
	useUpdateBot: () => ({ mutate: update, isPending: false, error: null }),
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
	runtime: "local",
	homeSessionId: "home-1",
	settings: { version: 1, orchestrator: { agent: "codex" } },
	repos: [],
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-01T00:00:00Z",
};

const section = (name: string) => userEvent.click(screen.getByRole("navigation").querySelector(`button:nth-of-type(${["General", "Repos", "Pull requests", "Approvals"].indexOf(name) + 1})`) as HTMLElement);

describe("BotSettingsDialog", () => {
	beforeEach(() => update.mockReset());

	it("opens on General with the name and the agent, and no look or role", () => {
		render(<BotSettingsDialog bot={bot} open onOpenChange={vi.fn()} />);
		expect(screen.getByRole("heading", { name: "General" })).toBeInTheDocument();
		expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("Bot 2");
		expect(screen.getByText("Codex")).toBeInTheDocument();
		expect(screen.queryByText(/Look|Role/)).not.toBeInTheDocument();
		expect(screen.getAllByRole("button").filter((button) => button.closest("nav")).map((button) => button.textContent)).toEqual(["General", "Repos", "Pull requests", "Approvals"]);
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
