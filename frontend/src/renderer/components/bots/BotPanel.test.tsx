import { render as renderRaw, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";

const { update, replace, checkRepo } = vi.hoisted(() => ({ update: vi.fn(), replace: vi.fn(), checkRepo: vi.fn() }));

vi.mock("../../hooks/useBots", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useBots")>()),
	useUpdateBot: () => ({ mutate: update, isPending: false, error: null, reset: vi.fn() }),
	useReplaceBotRepos: () => ({ mutateAsync: replace, isPending: false, error: null }),
	checkBotRepo: checkRepo,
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
		checkRepo.mockReset().mockImplementation(async (path: string) => ({ path, name: path.split("/").pop(), ready: true }));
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

	it("adds and removes repos as a whole list", async () => {
		render(<BotPanel bot={bot} />);
		await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
		expect(replace).toHaveBeenLastCalledWith({ botId: "b1", repos: [{ name: "web", path: "/src/web", setup: {} }, { path: "/src/new" }] });
		await userEvent.click(screen.getByRole("button", { name: "Remove web" }));
		expect(replace).toHaveBeenLastCalledWith({ botId: "b1", repos: [] });
	});

	it("shows a setup card instead of adding a folder that isn't ready", async () => {
		checkRepo.mockResolvedValue({ path: "/src/new", name: "new", ready: false, gaps: [{ id: "no_remote", options: [{ id: "create_github", recommended: true }, { id: "pick_other" }] }] });
		render(<BotPanel bot={bot} />);
		await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
		const card = await screen.findByRole("group", { name: "new isn't on GitHub yet." });
		expect(replace).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: /Pick another repo/ }));
		expect(card).not.toBeInTheDocument();
		expect(replace).not.toHaveBeenCalled();
	});

	it("offers a role when there is none, and saves it", async () => {
		render(<BotPanel bot={bot} />);
		expect(screen.getByRole("region", { name: "Role" })).toHaveTextContent("No role yet.");
		await userEvent.click(screen.getByRole("button", { name: "Choose a role" }));
		await userEvent.click(screen.getByRole("button", { name: "Orchestrator" }));
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(update).toHaveBeenCalledWith({ botId: "b1", settings: { version: 1, role: "orchestrator" } }, expect.anything());
	});

	it("reads a bot saved as a specialist as Something else in its job's words, and saves it as custom", async () => {
		render(<BotPanel bot={{ ...bot, settings: { version: 1, rules: "Be brief", role: "specialist" as "custom", roleDetail: "Keep CI green" } }} />);
		const role = screen.getByRole("region", { name: "Role" });
		expect(role).toHaveTextContent("Keep CI green");
		expect(role).not.toHaveTextContent("Specialist");
		await userEvent.click(screen.getByRole("button", { name: "Edit" }));
		expect(screen.getAllByRole("button", { pressed: false }).map((button) => button.textContent)).toEqual(["Orchestrator", "Quick tasks"]);
		const detail = screen.getByRole("textbox", { name: "Details" });
		expect(detail).toHaveValue("Keep CI green");
		await userEvent.clear(detail);
		await userEvent.type(detail, "Review pull requests");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		expect(update).toHaveBeenLastCalledWith({ botId: "b1", settings: { version: 1, rules: "Be brief", role: "custom", roleDetail: "Review pull requests" } }, expect.anything());
		await userEvent.clear(screen.getByRole("textbox", { name: "Details" }));
		expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
	});

	it("shows no objective any more", () => {
		render(<BotPanel bot={{ ...bot, objective: "Old objective" }} />);
		expect(screen.queryByText("Old objective")).not.toBeInTheDocument();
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
