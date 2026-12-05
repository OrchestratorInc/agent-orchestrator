import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";
import type { BotSetupRecord } from "../../lib/bot-setup";

const { updateBot, replaceRepos, openClone, checkRepo, state } = vi.hoisted(() => ({
	checkRepo: vi.fn(),
	updateBot: vi.fn(),
	replaceRepos: vi.fn(),
	openClone: vi.fn(),
	state: { bots: [] as unknown[], workspaces: [] as unknown[] },
}));

vi.mock("../../hooks/useBots", async (importOriginal) => ({
	botRepoInputs: (await importOriginal<typeof import("../../hooks/useBots")>()).botRepoInputs,
	checkBotRepo: checkRepo,
	useBots: () => ({ data: state.bots }),
	useReplaceBotRepos: () => ({ mutateAsync: replaceRepos, isPending: false }),
	useUpdateBot: () => ({ mutateAsync: updateBot, mutate: vi.fn(), isPending: false }),
}));
vi.mock("../../hooks/useWorkspaceQuery", () => ({ useWorkspaceQuery: () => ({ data: state.workspaces }) }));
vi.mock("./BotLookPopover", () => ({ BotLookPopover: () => <span>look</span> }));
vi.mock("./BotRepoAdder", () => ({
	useBotRepoAdding: ({ onAdd }: { onAdd: (path: string) => void }) => ({ openFolder: () => onAdd("/src/new"), openClone, elements: null }),
}));

import { BotSetup } from "./BotSetup";

const bot: Bot = {
	id: "b1",
	name: "Bot 2",
	color: "blue",
	runtime: "local",
	homeSessionId: "home-1",
	settings: { version: 1, askBeforeSessions: 2 },
	repos: [],
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-01T00:00:00Z",
};
const usedRepo = (path: string, name: string, addedAt: string) => ({ id: path, name, path, addedAt, setup: {} });

let latest: BotSetupRecord = {};
function Harness({ initial = {}, withBot = bot }: { initial?: BotSetupRecord; withBot?: Bot }) {
	const [record, setRecord] = useState<BotSetupRecord>(initial);
	latest = record;
	return <BotSetup bot={withBot} record={record} onRecord={setRecord} />;
}

const question = () => screen.getByRole("group", { name: /\?$/ });

const REPOS_QUESTION = "Which repos should I coordinate?";
const reposCard = () => screen.getByRole("group", { name: REPOS_QUESTION });

describe("BotSetup", () => {
	beforeEach(() => {
		updateBot.mockReset().mockResolvedValue({});
		replaceRepos.mockReset().mockResolvedValue({});
		checkRepo.mockReset().mockImplementation(async (path: string) => ({ path, name: path.split("/").pop(), ready: true }));
		openClone.mockReset();
		state.bots = [{ ...bot, id: "b0", repos: [usedRepo("/src/web", "web", "2026-11-30T00:00:00Z")] }];
		state.workspaces = [{ id: "p1", name: "api", path: "/src/api", kind: "local", sessions: [] }];
		latest = {};
	});

	it("greets by name and goes straight to the repos: every bot is an orchestrator, no role is asked", () => {
		render(<Harness />);
		expect(screen.getByText("Hi, I'm Bot 2. One quick question and I'll get to work.")).toBeInTheDocument();
		expect(question()).toHaveAccessibleName(REPOS_QUESTION);
		expect(screen.queryByText(/What role should I take on\?/)).not.toBeInTheDocument();
		expect(screen.queryByText(/Quick tasks|Something else/)).not.toBeInTheDocument();
		expect(updateBot).not.toHaveBeenCalled();
	});

	it("offers the repo actions lettered, then repos last used first, then Continue", () => {
		render(<Harness />);
		const choices = within(reposCard()).getAllByRole("button").map((button) => button.textContent ?? "");
		expect(choices.slice(0, 3)).toEqual(["AOpen a local folder", "BClone a repo", "CAdd later"]);
		expect(choices[3]).toContain("web");
		expect(choices[3]).toContain("Last used");
		expect(choices[4]).toContain("api");
		expect(choices.at(-1)).toBe("Continue");
	});

	it("checks only newly picked folders on Continue, and blocks on one that isn't ready", async () => {
		checkRepo.mockImplementation(async (path: string) => path === "/src/new"
			? { path, name: "new", ready: false, gaps: [{ id: "not_git", options: [{ id: "create_github", recommended: true }, { id: "pick_other" }] }] }
			: { path, name: "web", ready: true });
		render(<Harness withBot={{ ...bot, repos: [usedRepo("/src/web", "web", "2026-11-30T00:00:00Z")] }} />);
		const card = reposCard();
		await userEvent.click(within(card).getByRole("button", { name: /Open a local folder/ }));
		await userEvent.click(within(card).getByRole("button", { name: "Continue" }));
		expect(checkRepo.mock.calls.map(([path]) => path)).toEqual(["/src/new"]);
		const setup = await screen.findByRole("group", { name: "new isn't a Git repo yet, and it isn't on GitHub." });
		expect(within(setup).getAllByRole("button").map((button) => button.textContent)).toEqual([
			expect.stringContaining("Create a GitHub repo and push it"),
			expect.stringContaining("Pick another repo"),
		]);
		expect(replaceRepos).not.toHaveBeenCalled();
		expect(latest.repos).toBeUndefined();

		// B goes back to the repo question with that folder unpicked.
		await userEvent.keyboard("b");
		const again = reposCard();
		expect(within(again).getByRole("button", { name: /new/ })).toHaveAttribute("aria-pressed", "false");
		expect(within(again).getByRole("button", { name: /web/ })).toHaveAttribute("aria-pressed", "true");
		expect(replaceRepos).not.toHaveBeenCalled();
	});

	it("shows why a folder can never be a bot repo and keeps the question open", async () => {
		checkRepo.mockRejectedValue({ code: "BOT_FOLDER_NESTED_REPOS", message: "folder holds other repos: a, b" });
		render(<Harness />);
		const card = reposCard();
		await userEvent.click(within(card).getByRole("button", { name: /Open a local folder/ }));
		await userEvent.click(within(card).getByRole("button", { name: "Continue" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("folder holds other repos: a, b");
		expect(replaceRepos).not.toHaveBeenCalled();
	});

	it("opens the clone dialog from Clone a repo, by click or letter", async () => {
		render(<Harness />);
		const card = reposCard();
		await userEvent.click(within(card).getByRole("button", { name: /Clone a repo/ }));
		expect(openClone).toHaveBeenCalledTimes(1);
		card.focus();
		await userEvent.keyboard("b");
		expect(openClone).toHaveBeenCalledTimes(2);
	});

	it("answers by letter key, and with the arrows and Enter", async () => {
		render(<Harness />);
		question().focus();
		await userEvent.keyboard("{ArrowDown}{Enter}");
		expect(openClone).toHaveBeenCalledTimes(1);
		await userEvent.keyboard("c");
		expect(latest).toEqual({ repos: { later: true }, done: true });
	});

	it("has no answer field below the question card", () => {
		render(<Harness />);
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
	});

	it("keeps the letters on the repo actions and lists the repos after them, saying more can be picked", async () => {
		render(<Harness />);
		const card = reposCard();
		expect(within(card).getByText("Your repos")).toBeInTheDocument();
		expect(within(card).queryByText("You can pick more than one.")).not.toBeInTheDocument();
		await userEvent.click(within(card).getByRole("button", { name: /web/ }));
		expect(within(card).getAllByRole("button")[0]).toHaveTextContent("AOpen a local folder");
		expect(within(card).getByText("You can pick more than one.")).toBeInTheDocument();
	});

	it("picks several repos, from the list and a local folder, then Continue", async () => {
		render(<Harness />);
		const card = reposCard();
		const continueButton = within(card).getByRole("button", { name: "Continue" });
		expect(continueButton).toBeDisabled();
		await userEvent.click(within(card).getByRole("button", { name: /web/ }));
		await userEvent.click(within(card).getByRole("button", { name: /api/ }));
		await userEvent.click(within(card).getByRole("button", { name: /Open a local folder/ }));
		expect(within(card).getByRole("button", { name: /new/ })).toHaveAttribute("aria-pressed", "true");
		expect(replaceRepos).not.toHaveBeenCalled();
		await userEvent.click(continueButton);
		expect(replaceRepos).toHaveBeenCalledWith({ botId: "b1", repos: [{ path: "/src/web" }, { path: "/src/api" }, { path: "/src/new" }] });
		expect(latest).toEqual({ repos: { names: ["web", "api", "new"] }, done: true });
		expect(updateBot).not.toHaveBeenCalled();
	});

	it("shows the answer on the left, before its Change", () => {
		render(<Harness initial={{ repos: { names: ["web"] }, done: true }} />);
		const answers = screen.getByRole("list", { name: "Setup answers" });
		expect(answers).toHaveTextContent(REPOS_QUESTION);
		const answer = answers.querySelector("[data-setup-record='repos'] div");
		expect(answer?.firstElementChild).toHaveTextContent("web");
		expect(answer?.lastElementChild).toHaveTextContent("Change");
	});

	it("finishes with Add later, saving nothing when the bot has no repos", async () => {
		render(<Harness />);
		await userEvent.click(within(reposCard()).getByRole("button", { name: /Add later/ }));
		expect(latest).toEqual({ repos: { later: true }, done: true });
		expect(replaceRepos).not.toHaveBeenCalled();
	});

	it("clears repos picked before a Change when the answer becomes Add later", async () => {
		render(<Harness withBot={{ ...bot, repos: [usedRepo("/src/web", "web", "2026-11-30T00:00:00Z")] }} />);
		await userEvent.click(within(reposCard()).getByRole("button", { name: /Add later/ }));
		expect(replaceRepos).toHaveBeenCalledWith({ botId: "b1", repos: [] });
		expect(latest).toEqual({ repos: { later: true }, done: true });
	});

	it("reopens the answer with Change", async () => {
		render(<Harness initial={{ repos: { names: ["web"] }, done: true }} />);
		await userEvent.click(screen.getByRole("button", { name: "Change" }));
		expect(reposCard()).toBeInTheDocument();
		expect(latest).toEqual({ done: false });
	});

	it("keeps the question open and says so when saving fails", async () => {
		replaceRepos.mockRejectedValue({ code: "INVALID_JSON", message: "Invalid JSON body" });
		render(<Harness />);
		await userEvent.click(within(reposCard()).getByRole("button", { name: /web/ }));
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Continue" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Invalid JSON body");
		expect(latest.repos).toBeUndefined();
		expect(reposCard()).toBeInTheDocument();
	});
});
