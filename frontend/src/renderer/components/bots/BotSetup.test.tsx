import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";
import type { BotSetupRecord } from "../../lib/bot-setup";

const { updateRole, replaceRepos, openClone, checkRepo, state } = vi.hoisted(() => ({
	checkRepo: vi.fn(),
	updateRole: vi.fn(),
	replaceRepos: vi.fn(),
	openClone: vi.fn(),
	state: { bots: [] as unknown[], workspaces: [] as unknown[] },
}));

vi.mock("../../hooks/useBots", async (importOriginal) => ({
	botRepoInputs: (await importOriginal<typeof import("../../hooks/useBots")>()).botRepoInputs,
	checkBotRepo: checkRepo,
	useBots: () => ({ data: state.bots }),
	useReplaceBotRepos: () => ({ mutateAsync: replaceRepos, isPending: false }),
	useUpdateBot: () => ({ mutateAsync: updateRole, mutate: vi.fn(), isPending: false }),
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
	settings: { version: 1, rules: "Be brief" },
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

describe("BotSetup", () => {
	beforeEach(() => {
		updateRole.mockReset().mockResolvedValue({});
		replaceRepos.mockReset().mockResolvedValue({});
		checkRepo.mockReset().mockImplementation(async (path: string) => ({ path, name: path.split("/").pop(), ready: true }));
		openClone.mockReset();
		state.bots = [{ ...bot, id: "b0", repos: [usedRepo("/src/web", "web", "2026-11-30T00:00:00Z")] }];
		state.workspaces = [{ id: "p1", name: "api", path: "/src/api", kind: "local", sessions: [] }];
		latest = {};
	});

	it("greets by name and asks the role first, with the four choices and their one-line descriptions", () => {
		render(<Harness />);
		expect(screen.getByText("Hi, I'm Bot 2. Two quick questions and I'll get to work.")).toBeInTheDocument();
		const card = screen.getByRole("group", { name: "What role should I take on?" });
		const names = within(card).getAllByRole("button").map((button) => button.textContent);
		expect(names).toEqual([
			"AOrchestratorPlans and manages long-running work across your repos",
			"BQuick tasksRuns short tasks and brings the result back here",
			"CSomething else",
			"DAdd later",
		]);
		expect(card).not.toHaveTextContent(/Specialist|Quick helper/);
	});

	it("saves a picked role in the bot's whole settings, collapses it with Change, and offers repos last used first", async () => {
		render(<Harness />);
		await userEvent.click(screen.getByRole("button", { name: /Quick tasks/ }));
		expect(updateRole).toHaveBeenCalledWith({ botId: "b1", settings: { version: 1, rules: "Be brief", role: "quick" } });
		expect(latest.role).toEqual({ role: "quick" });
		const answers = screen.getByRole("list", { name: "Setup answers" });
		expect(answers).toHaveTextContent("What role should I take on?");
		expect(answers).toHaveTextContent("Quick tasks");
		expect(within(answers).getByRole("button", { name: "Change" })).toBeInTheDocument();
		const card = screen.getByRole("group", { name: "Which repos should I work in?" });
		const choices = within(card).getAllByRole("button").map((button) => button.textContent);
		expect(choices[3]).toContain("web");
		expect(choices[3]).toContain("Last used");
		expect(choices[4]).toContain("api");
		expect(choices.slice(0, 3)).toEqual([
			expect.stringContaining("Open a local folder"),
			expect.stringContaining("Clone a repo"),
			expect.stringContaining("Add later"),
		]);
		expect(choices.at(-1)).toBe("Continue");
	});

	it("lets any role pick several repos, from the list and a local folder, then Continue", async () => {
		render(<Harness initial={{ role: { role: "quick" } }} />);
		const card = screen.getByRole("group", { name: "Which repos should I work in?" });
		const continueButton = within(card).getByRole("button", { name: "Continue" });
		expect(continueButton).toBeDisabled();
		await userEvent.click(within(card).getByRole("button", { name: /web/ }));
		await userEvent.click(within(card).getByRole("button", { name: /Open a local folder/ }));
		expect(within(card).getByRole("button", { name: /new/ })).toHaveAttribute("aria-pressed", "true");
		expect(replaceRepos).not.toHaveBeenCalled();
		await userEvent.click(continueButton);
		expect(replaceRepos).toHaveBeenCalledWith({ botId: "b1", repos: [{ path: "/src/web" }, { path: "/src/new" }] });
		expect(latest).toMatchObject({ repos: { names: ["web", "new"] }, done: true });
	});

	it("checks only newly picked folders on Continue, and blocks on one that isn't ready", async () => {
		checkRepo.mockImplementation(async (path: string) => path === "/src/new"
			? { path, name: "new", ready: false, gaps: [{ id: "not_git", options: [{ id: "create_github", recommended: true }, { id: "pick_other" }] }] }
			: { path, name: "web", ready: true });
		render(<Harness withBot={{ ...bot, repos: [usedRepo("/src/web", "web", "2026-11-30T00:00:00Z")] }} initial={{ role: { role: "quick" } }} />);
		const card = screen.getByRole("group", { name: "Which repos should I work in?" });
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
		const again = screen.getByRole("group", { name: "Which repos should I work in?" });
		expect(within(again).getByRole("button", { name: /new/ })).toHaveAttribute("aria-pressed", "false");
		expect(within(again).getByRole("button", { name: /web/ })).toHaveAttribute("aria-pressed", "true");
		expect(replaceRepos).not.toHaveBeenCalled();
	});

	it("shows why a folder can never be a bot repo and keeps the question open", async () => {
		checkRepo.mockRejectedValue({ code: "BOT_FOLDER_NESTED_REPOS", message: "folder holds other repos: a, b" });
		render(<Harness initial={{ role: { role: "quick" } }} />);
		const card = screen.getByRole("group", { name: "Which repos should I work in?" });
		await userEvent.click(within(card).getByRole("button", { name: /Open a local folder/ }));
		await userEvent.click(within(card).getByRole("button", { name: "Continue" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("folder holds other repos: a, b");
		expect(replaceRepos).not.toHaveBeenCalled();
	});

	it("opens the clone dialog from Clone a repo, by click or letter", async () => {
		render(<Harness initial={{ role: { role: "quick" } }} />);
		const card = screen.getByRole("group", { name: "Which repos should I work in?" });
		await userEvent.click(within(card).getByRole("button", { name: /Clone a repo/ }));
		expect(openClone).toHaveBeenCalledTimes(1);
		card.focus();
		await userEvent.keyboard("b");
		expect(openClone).toHaveBeenCalledTimes(2);
	});

	it("answers by letter key, and with the arrows and Enter", async () => {
		render(<Harness />);
		question().focus();
		await userEvent.keyboard("a");
		expect(updateRole).toHaveBeenCalledWith({ botId: "b1", settings: { version: 1, rules: "Be brief", role: "orchestrator" } });
		await screen.findByRole("group", { name: "Which repos should I coordinate?" });
		render(<Harness initial={{}} />);
		const second = screen.getAllByRole("group", { name: "What role should I take on?" })[0];
		second.focus();
		await userEvent.keyboard("{ArrowDown}{Enter}");
		expect(updateRole).toHaveBeenLastCalledWith({ botId: "b1", settings: { version: 1, rules: "Be brief", role: "quick" } });
	});

	it("goes straight from the role to the repos, with no job question", async () => {
		render(<Harness />);
		await userEvent.click(screen.getByRole("button", { name: /Something else/ }));
		await userEvent.type(screen.getByRole("textbox", { name: "Something else" }), "Docs keeper{Enter}");
		expect(screen.getByRole("group", { name: "Which repos should I work in?" })).toBeInTheDocument();
		expect(screen.queryByText("What's the one job I should own?")).not.toBeInTheDocument();
	});

	it("saves Something else from its field on Enter, in the user's words", async () => {
		render(<Harness />);
		await userEvent.click(screen.getByRole("button", { name: /Something else/ }));
		await userEvent.type(screen.getByRole("textbox", { name: "Something else" }), "Release captain{Enter}");
		expect(updateRole).toHaveBeenCalledWith({ botId: "b1", settings: { version: 1, rules: "Be brief", role: "custom", roleDetail: "Release captain" } });
		expect(screen.getByRole("list", { name: "Setup answers" })).toHaveTextContent("Release captain");
	});

	it("has no answer field below the question card", () => {
		render(<Harness />);
		expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
	});

	it("keeps the letters on the repo actions and lists the repos after them, saying more can be picked", async () => {
		render(<Harness initial={{ role: { role: "quick" } }} />);
		const card = screen.getByRole("group", { name: "Which repos should I work in?" });
		const rows = within(card).getAllByRole("button").map((button) => button.textContent ?? "");
		expect(rows.slice(0, 3)).toEqual(["AOpen a local folder", "BClone a repo", "CAdd later"]);
		expect(rows[3]).toMatch(/web/);
		expect(within(card).getByText("Your repos")).toBeInTheDocument();
		expect(within(card).queryByText("You can pick more than one.")).not.toBeInTheDocument();
		await userEvent.click(within(card).getByRole("button", { name: /web/ }));
		expect(within(card).getAllByRole("button")[0]).toHaveTextContent("AOpen a local folder");
		expect(within(card).getByText("You can pick more than one.")).toBeInTheDocument();
		await userEvent.keyboard("c");
		expect(latest).toMatchObject({ repos: { later: true } });
	});

	it("shows an answer on the left, before its Change", () => {
		render(<Harness initial={{ role: { role: "orchestrator" } }} />);
		const answer = screen.getByRole("list", { name: "Setup answers" }).querySelector("[data-setup-record='role'] div");
		expect(answer?.firstElementChild).toHaveTextContent("Orchestrator");
		expect(answer?.lastElementChild).toHaveTextContent("Change");
	});

	it("lets an orchestrator pick several repos, add another, then Continue", async () => {
		render(<Harness initial={{ role: { role: "orchestrator" } }} />);
		const card = screen.getByRole("group", { name: "Which repos should I coordinate?" });
		const continueButton = within(card).getByRole("button", { name: "Continue" });
		expect(continueButton).toBeDisabled();
		await userEvent.click(within(card).getByRole("button", { name: /web/ }));
		await userEvent.click(within(card).getByRole("button", { name: /api/ }));
		await userEvent.click(within(card).getByRole("button", { name: /Open a local folder/ }));
		expect(within(card).getByRole("button", { name: /new/ })).toHaveAttribute("aria-pressed", "true");
		expect(replaceRepos).not.toHaveBeenCalled();
		await userEvent.click(continueButton);
		expect(replaceRepos).toHaveBeenCalledWith({ botId: "b1", repos: [{ path: "/src/web" }, { path: "/src/api" }, { path: "/src/new" }] });
		expect(latest).toMatchObject({ repos: { names: ["web", "api", "new"] }, done: true });
	});

	it("finishes a working bot with Add later on both, saving nothing", async () => {
		render(<Harness />);
		await userEvent.click(screen.getByRole("button", { name: /Add later/ }));
		await userEvent.click(screen.getByRole("button", { name: /Add later/ }));
		expect(latest).toEqual({ role: { later: true }, repos: { later: true }, done: true });
		expect(updateRole).not.toHaveBeenCalled();
		expect(replaceRepos).not.toHaveBeenCalled();
	});

	it("unsets a role picked before a Change when the answer becomes Add later", async () => {
		render(<Harness withBot={{ ...bot, settings: { version: 1, rules: "Be brief", role: "quick" } }} />);
		await userEvent.click(screen.getByRole("button", { name: /Add later/ }));
		expect(updateRole).toHaveBeenCalledWith({ botId: "b1", settings: { version: 1, rules: "Be brief" } });
		expect(latest.role).toEqual({ later: true });
	});

	it("clears repos picked before a Change when the answer becomes Add later, as the role's does", async () => {
		render(<Harness withBot={{ ...bot, repos: [usedRepo("/src/web", "web", "2026-11-30T00:00:00Z")] }} initial={{ role: { role: "quick" } }} />);
		const card = screen.getByRole("group", { name: "Which repos should I work in?" });
		await userEvent.click(within(card).getByRole("button", { name: /Add later/ }));
		expect(replaceRepos).toHaveBeenCalledWith({ botId: "b1", repos: [] });
		expect(latest).toMatchObject({ repos: { later: true }, done: true });
	});

	it("saves nothing for Add later on repos when the bot has none", async () => {
		render(<Harness initial={{ role: { role: "quick" } }} />);
		await userEvent.click(within(screen.getByRole("group", { name: "Which repos should I work in?" })).getByRole("button", { name: /Add later/ }));
		expect(replaceRepos).not.toHaveBeenCalled();
		expect(latest).toMatchObject({ repos: { later: true }, done: true });
	});

	it("reopens an answer with Change", async () => {
		render(<Harness initial={{ role: { role: "quick" } }} />);
		await userEvent.click(screen.getByRole("button", { name: "Change" }));
		expect(screen.getByRole("group", { name: "What role should I take on?" })).toBeInTheDocument();
		expect(latest.role).toBeUndefined();
	});

	it("keeps the question open and says so when saving fails", async () => {
		updateRole.mockRejectedValue({ code: "INVALID_JSON", message: "Invalid JSON body" });
		render(<Harness />);
		await userEvent.click(screen.getByRole("button", { name: /Orchestrator/ }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Invalid JSON body");
		expect(latest.role).toBeUndefined();
		expect(screen.getByRole("group", { name: "What role should I take on?" })).toBeInTheDocument();
	});
});
