import { render as renderRaw, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";

const { update, replace } = vi.hoisted(() => ({ update: vi.fn(), replace: vi.fn() }));

vi.mock("../../hooks/useBots", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useBots")>()),
	useUpdateBot: () => ({ mutate: update, isPending: false, error: null, reset: vi.fn() }),
	useReplaceBotRepos: () => ({ mutateAsync: replace, isPending: false, error: null }),
}));
vi.mock("./BotSessionList", () => ({ BotSessionList: () => <p>sessions</p> }));
vi.mock("./BotRepoAdder", () => ({
	BotRepoAdder: ({ onAdd }: { onAdd: (path: string) => void }) => <button type="button" onClick={() => onAdd("/src/new")}>Add repo</button>,
}));

import { TooltipProvider } from "../ui/tooltip";
import { BotPanel } from "./BotPanel";

const render = (ui: ReactElement) => renderRaw(<TooltipProvider>{ui}</TooltipProvider>);

const bot: Bot = {
	id: "b1",
	name: "Bot 3",
	color: "teal",
	runtime: "local",
	homeSessionId: "home-1",
	settings: { version: 1 },
	repos: [{ id: "r1", name: "web", path: "/src/web", addedAt: "2026-11-01T00:00:00Z", setup: {} }],
	createdAt: "2026-11-01T00:00:00Z",
	updatedAt: "2026-11-01T00:00:00Z",
};

describe("BotPanel", () => {
	beforeEach(() => {
		update.mockReset();
		replace.mockReset().mockResolvedValue(undefined);
	});

	it("renames the bot when the name field is left", async () => {
		render(<BotPanel bot={bot} />);
		const field = screen.getByRole("textbox", { name: "Name" });
		await userEvent.clear(field);
		await userEvent.type(field, "Release bot{Enter}");
		expect(update).toHaveBeenCalledWith({ botId: "b1", name: "Release bot" });
	});

	it("does not save an empty or unchanged name", async () => {
		render(<BotPanel bot={bot} />);
		const field = screen.getByRole("textbox", { name: "Name" });
		await userEvent.clear(field);
		await userEvent.tab();
		expect(update).not.toHaveBeenCalled();
		expect(field).toHaveValue("Bot 3");
	});

	it("changes the colour and the character from the look popover, keeping the other", async () => {
		render(<BotPanel bot={{ ...bot, color: "teal.tuner" }} />);
		await userEvent.click(screen.getByRole("button", { name: "Change Bot 3's look" }));
		await userEvent.click(screen.getByRole("radio", { name: "Violet" }));
		expect(update).toHaveBeenLastCalledWith({ botId: "b1", color: "violet.tuner" });
		await userEvent.click(screen.getByRole("button", { name: "Next character" }));
		expect(update).toHaveBeenLastCalledWith({ botId: "b1", color: "teal.crash" });
	});

	it("names the bot's character under its name", () => {
		render(<BotPanel bot={{ ...bot, color: "teal.listener" }} />);
		expect(screen.getByText("Listener")).toBeInTheDocument();
	});

	it("closes from its own button", async () => {
		const onClose = vi.fn();
		render(<BotPanel bot={bot} onClose={onClose} />);
		await userEvent.click(screen.getByRole("button", { name: "Close bot details" }));
		expect(onClose).toHaveBeenCalled();
	});

	it("adds and removes repos as a whole list", async () => {
		render(<BotPanel bot={bot} />);
		await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
		expect(replace).toHaveBeenLastCalledWith({ botId: "b1", repos: [{ name: "web", path: "/src/web", setup: {} }, { path: "/src/new" }] });
		await userEvent.click(screen.getByRole("button", { name: "Remove web" }));
		expect(replace).toHaveBeenLastCalledWith({ botId: "b1", repos: [] });
	});

	it("offers an objective when there is none, and saves it", async () => {
		render(<BotPanel bot={bot} />);
		await userEvent.click(screen.getByRole("button", { name: "Add an objective" }));
		await userEvent.type(screen.getByRole("textbox", { name: "Objective" }), "Ship the release");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(update).toHaveBeenCalledWith({ botId: "b1", objective: "Ship the release" }, expect.anything());
	});

	it("edits an existing objective", async () => {
		render(<BotPanel bot={{ ...bot, objective: "Keep CI green" }} />);
		expect(screen.getByText("Keep CI green")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Edit" }));
		expect(screen.getByRole("textbox", { name: "Objective" })).toHaveValue("Keep CI green");
	});

	it("shows the bot's agent read-only", () => {
		render(<BotPanel bot={{ ...bot, settings: { version: 1, orchestrator: { agent: "codex" }, worker: { agent: "codex" } } }} />);
		expect(screen.getByRole("region", { name: "Agent" })).toHaveTextContent("Codex");
		expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
	});

	it("leaves deleting the bot to its sidebar row", () => {
		render(<BotPanel bot={bot} />);
		expect(screen.queryByRole("button", { name: "Delete bot" })).not.toBeInTheDocument();
	});
});
