import { render as renderRaw, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";

const { update, replace, checkRepo, sessionsState } = vi.hoisted(() => ({ update: vi.fn(), replace: vi.fn(), checkRepo: vi.fn(), sessionsState: { list: [] as object[], isError: false, retrying: false } }));

vi.mock("../../hooks/useBots", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useBots")>()),
	useUpdateBot: () => ({ mutate: update, isPending: false, error: null, reset: vi.fn() }),
	useReplaceBotRepos: () => ({ mutateAsync: replace, isPending: false, error: null }),
	useBotSessions: () => ({
		data: sessionsState.isError || sessionsState.retrying ? undefined : sessionsState.list,
		isError: sessionsState.isError,
		errorUpdateCount: sessionsState.isError || sessionsState.retrying ? 1 : 0,
	}),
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

	it("undoes a name edit on Escape without saving it", async () => {
		render(<BotPanel bot={bot} />);
		const field = screen.getByRole("textbox", { name: "Name" });
		await userEvent.clear(field);
		await userEvent.type(field, "Release bot{Escape}");
		expect(field).toHaveValue("Bot 3");
		expect(update).not.toHaveBeenCalled();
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

	it("shows the workers' PR settings with project defaults and saves each into the bot's settings", async () => {
		render(<BotPanel bot={{ ...bot, settings: { version: 1, reviewers: [{ harness: "codex" }] } }} />);
		expect(screen.getByRole("region", { name: "Pull requests" })).toBeInTheDocument();
		expect(screen.getByRole("switch", { name: "Auto review PRs" })).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Workers request a built-in review" })).not.toBeChecked();
		expect(screen.getByRole("switch", { name: "Automatically fix CI failures" })).toBeChecked();
		expect(screen.getByRole("switch", { name: "Automatically fix review comments" })).toBeChecked();

		await userEvent.click(screen.getByRole("switch", { name: "Auto review PRs" }));
		expect(update).toHaveBeenLastCalledWith({ botId: "b1", settings: { version: 1, reviewers: [{ harness: "codex" }], autoReview: true } });
		await userEvent.click(screen.getByRole("switch", { name: "Automatically fix CI failures" }));
		expect(update).toHaveBeenLastCalledWith({ botId: "b1", settings: { version: 1, reviewers: [{ harness: "codex" }], autoInjectCI: false } });
	});

	it("has no PR settings until the bot has a repo", () => {
		render(<BotPanel bot={{ ...bot, repos: [] }} />);
		expect(screen.queryByRole("region", { name: "Pull requests" })).not.toBeInTheDocument();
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

	it("has no role to choose or edit: every bot is an orchestrator", () => {
		render(<BotPanel bot={{ ...bot, settings: { version: 1, role: "orchestrator" } }} />);
		expect(screen.queryByRole("region", { name: "Role" })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Choose a role|Edit/ })).not.toBeInTheDocument();
		expect(screen.queryByText(/Orchestrator/)).not.toBeInTheDocument();
	});

	it("leaves deleting the bot to its sidebar row", () => {
		render(<BotPanel bot={bot} />);
		expect(screen.queryByRole("button", { name: "Delete bot" })).not.toBeInTheDocument();
	});

	it("shows Sessions only once the bot has some", () => {
		sessionsState.list = [];
		const { unmount } = render(<BotPanel bot={bot} />);
		expect(screen.queryByRole("region", { name: "Sessions" })).not.toBeInTheDocument();
		unmount();
		sessionsState.list = [{ id: "s1" }];
		render(<BotPanel bot={bot} />);
		expect(screen.getByRole("region", { name: "Sessions" })).toBeInTheDocument();
		sessionsState.list = [];
	});

	it("shows Sessions when they couldn't be read, so the error is seen", () => {
		sessionsState.isError = true;
		render(<BotPanel bot={bot} />);
		expect(screen.getByRole("region", { name: "Sessions" })).toBeInTheDocument();
		sessionsState.isError = false;
	});

	it("keeps Sessions up while a failed read is retried, so the list doesn't remount and retry again", () => {
		sessionsState.isError = true;
		const { rerender } = render(<BotPanel bot={bot} />);
		// The retry puts the query back to pending: no error and still no list.
		sessionsState.isError = false;
		sessionsState.retrying = true;
		rerender(<TooltipProvider><BotPanel bot={bot} /></TooltipProvider>);
		expect(screen.getByRole("region", { name: "Sessions" })).toBeInTheDocument();
		sessionsState.retrying = false;
	});
});
