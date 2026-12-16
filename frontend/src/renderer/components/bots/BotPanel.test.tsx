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
	useBots: () => ({ data: [] }),
}));
vi.mock("../../hooks/useRepoSetup", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useRepoSetup")>()),
	checkRepo,
}));
vi.mock("./BotSessionList", () => ({ BotSessionList: () => <p>sessions</p> }));
vi.mock("./BotRepoAdder", () => ({
	BotRepoAdder: ({ onAdd }: { onAdd: (path: string) => void }) => <button type="button" onClick={() => onAdd("/src/new")}>Add repo</button>,
}));

import { TooltipProvider } from "../ui/tooltip";
import { BotPanel } from "./BotPanel";
import { BotOpsProvider, StandaloneBotOpsProvider, useStandaloneBotOps } from "./bot-ops";

// A standalone bot's panel, changing it through the bots API (mocked above).
const render = (ui: ReactElement<{ bot: Bot }>) => renderRaw(<TooltipProvider><StandaloneBotOpsProvider bot={ui.props.bot}>{ui}</StandaloneBotOpsProvider></TooltipProvider>);

const bot: Bot = {
	id: "b1",
	name: "Bot 3",
	color: "teal",
	objective: "Ship it",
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

	it("shows no Objective for a project's orchestrator, though it has one to edit", () => {
		const setObjective = vi.fn();
		function OrchestratorOps({ children }: { children: ReactElement }) {
			const ops = useStandaloneBotOps(bot);
			return <BotOpsProvider ops={{ ...ops, setObjective }}>{children}</BotOpsProvider>;
		}
		renderRaw(<TooltipProvider><OrchestratorOps><BotPanel bot={{ ...bot, objective: "Ship it", orchestrator: true }} /></OrchestratorOps></TooltipProvider>);
		expect(screen.queryByText("Objective")).toBeNull();
		expect(screen.queryByRole("textbox", { name: "Objective" })).toBeNull();
		expect(document.getElementById("bot-panel-objective")).toBeNull();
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

	it("leaves the workers' PR settings to bot settings", () => {
		render(<BotPanel bot={bot} />);
		expect(screen.queryByRole("region", { name: "Pull requests" })).not.toBeInTheDocument();
		expect(screen.queryByRole("switch")).not.toBeInTheDocument();
	});

	it("shows no character name under the bot's name", () => {
		render(<BotPanel bot={{ ...bot, color: "teal.listener" }} />);
		expect(screen.queryByText("Listener")).not.toBeInTheDocument();
		render(<BotPanel bot={{ ...bot, color: "blue" }} />);
		expect(screen.queryByText("Conductor")).not.toBeInTheDocument();
	});

	it("adds and removes repos as a whole list", async () => {
		render(<BotPanel bot={bot} />);
		await userEvent.click(screen.getByRole("button", { name: "Add repo" }));
		expect(replace).toHaveBeenLastCalledWith({ botId: "b1", repos: [{ name: "web", path: "/src/web", setup: {} }, { path: "/src/new" }] });
		await userEvent.click(screen.getByRole("button", { name: "Remove web" }));
		expect(replace).toHaveBeenLastCalledWith({ botId: "b1", repos: [] });
	});

	it("has no role to choose or edit: every bot is an orchestrator", () => {
		render(<BotPanel bot={{ ...bot, settings: { version: 1, role: "orchestrator" } } as Bot} />);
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
		rerender(<TooltipProvider><StandaloneBotOpsProvider bot={bot}><BotPanel bot={bot} /></StandaloneBotOpsProvider></TooltipProvider>);
		expect(screen.getByRole("region", { name: "Sessions" })).toBeInTheDocument();
		sessionsState.retrying = false;
	});
});
