import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { type ReactNode, useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";
import type { BotSetupRecord } from "../../lib/bot-setup";

const { replaceRepos, openClone, checkRepo, clone, state } = vi.hoisted(() => ({
	replaceRepos: vi.fn(),
	openClone: vi.fn(),
	checkRepo: vi.fn(),
	clone: { fake: undefined as object | undefined },
	state: { bots: [] as unknown[], workspaces: [] as unknown[], hostWorkspaces: [] as unknown[] },
}));

vi.mock("../../hooks/useBots", async (importOriginal) => ({
	botRepoInputs: (await importOriginal<typeof import("../../hooks/useBots")>()).botRepoInputs,
	useBots: () => ({ data: state.bots }),
	useReplaceBotRepos: () => ({ mutateAsync: replaceRepos, isPending: false }),
	useUpdateBot: () => ({ mutate: vi.fn(), isPending: false, error: null }),
	useBotSessions: () => ({ data: [] }),
}));
vi.mock("../../hooks/useRepoSetup", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useRepoSetup")>()),
	checkRepo,
}));
vi.mock("../../hooks/usePreparedClone", async (importOriginal) => {
	const { usePreparedClone } = await importOriginal<typeof import("../../hooks/usePreparedClone")>();
	return { usePreparedClone: (hostId?: string) => ({ ...usePreparedClone(hostId), ...clone.fake }) };
});
vi.mock("../../hooks/useWorkspaceQuery", () => ({
	useWorkspaceQuery: () => ({ data: state.workspaces }),
	useRemoteHostWorkspacesQuery: () => ({ data: state.hostWorkspaces }),
}));
vi.mock("./BotRepoAdder", () => ({
	useBotRepoAdding: ({ onAdd }: { onAdd: (path: string) => void }) => ({ openFolder: () => onAdd("/src/new"), openClone, elements: null }),
}));
vi.mock("./BotRepoSetup", () => ({
	BotRepoSetupQueue: ({ items, onReady, onPickOther }: { items: { path: string }[]; onReady: (setUp: object[]) => void; onPickOther: (path: string, setUp: object[]) => void }) => {
		const setUp = (list: { path: string }[]) => list.map((item) => ({ path: item.path, name: "new", repository: "me/new", url: "https://github.com/me/new", private: true }));
		return (
			<div>
				<p>Set up {items.map((item) => item.path).join(", ")}</p>
				<button type="button" onClick={() => onReady(setUp(items))}>
					finish repo setup
				</button>
				{/* Every folder but the last set up, then another picked for the last. */}
				<button type="button" onClick={() => onPickOther(items[items.length - 1].path, setUp(items.slice(0, -1)))}>
					pick another for the last
				</button>
			</div>
		);
	},
}));

import { TooltipProvider } from "../ui/tooltip";
import { BubbleReplies } from "../chat/ChatTimelineItems";
import { BotOpsProvider, StandaloneBotOpsProvider, useStandaloneBotOps } from "./bot-ops";
import { BotSetup, BotSetupReady } from "./BotSetup";

const bot: Bot = {
	id: "b1",
	name: "Bot 2",
	color: "blue",
	objective: "Ship it",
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
	return <TooltipProvider><StandaloneBotOpsProvider bot={withBot}><BotSetup bot={withBot} record={record} onRecord={setRecord} /></StandaloneBotOpsProvider></TooltipProvider>;
}

/** The bot's operations as a self-hosted orchestrator's on Box B. */
function OnBoxB({ children }: { children: ReactNode }) {
	const ops = useStandaloneBotOps(bot);
	return <BotOpsProvider ops={{ ...ops, host: { id: "box-b", label: "Box B" } }}>{children}</BotOpsProvider>;
}
function HostHarness() {
	const [record, setRecord] = useState<BotSetupRecord>({});
	return <TooltipProvider><OnBoxB><BotSetup bot={bot} record={record} onRecord={setRecord} /></OnBoxB></TooltipProvider>;
}

const REPOS_QUESTION = "Which repos should I coordinate?";
const reposCard = () => screen.getByRole("group", { name: REPOS_QUESTION });

describe("BotSetup", () => {
	beforeEach(() => {
		replaceRepos.mockReset().mockResolvedValue({});
		checkRepo.mockReset().mockImplementation(async (path: string) => ({ path, name: path.split("/").pop(), ready: true }));
		openClone.mockReset();
		clone.fake = undefined;
		state.bots = [{ ...bot, id: "b0", repos: [usedRepo("/src/web", "web", "2026-11-30T00:00:00Z")] }];
		state.workspaces = [{ id: "p1", name: "api", path: "/src/api", kind: "local", sessions: [] }];
		state.hostWorkspaces = [{ id: "p9", name: "box-api", path: "/srv/box-api", kind: "local", sessions: [], hostId: "box-b" }];
		latest = {};
	});

	it("says its greeting and ready line in bubbles in a bubbles chat, and beside its face otherwise", () => {
		const greeting = "Hi, I'm Bot 2. One quick question and I'll get to work.";
		const { unmount } = render(<Harness />);
		expect(screen.getByText(greeting)).not.toHaveClass("chat-bubble");
		unmount();
		render(
			<BubbleReplies.Provider value>
				<Harness />
				<BotSetupReady bot={bot} />
			</BubbleReplies.Provider>,
		);
		expect(screen.getByText(greeting)).toHaveClass("chat-bubble");
		expect(screen.getByText("Let's get started. What should I work on?")).toHaveClass("chat-bubble");
		// Each setup line is its own response, with the face beside it; the question lines up under the bubbles.
		expect(screen.getByText(greeting).parentElement?.querySelector("[data-bot-character]")).toBeInTheDocument();
		expect(reposCard().closest(".pl-7")).toBeInTheDocument();
	});

	it("greets by name and asks only the repos: every bot is an orchestrator, no role is asked", () => {
		render(<Harness />);
		expect(screen.getByText("Hi, I'm Bot 2. One quick question and I'll get to work.")).toBeInTheDocument();
		expect(reposCard()).toBeInTheDocument();
		expect(screen.queryByText(/What role should I take on\?/)).not.toBeInTheDocument();
	});

	it("letters the repos, last used first, with the actions and Continue below them", () => {
		render(<Harness />);
		const card = reposCard();
		expect(within(card).getByText("Pick one or more.")).toBeInTheDocument();
		const choices = within(card).getAllByRole("button").map((button) => button.textContent);
		expect(choices[0]).toBe("AwebLast used");
		expect(choices[1]).toBe("Bapi");
		expect(choices.slice(2)).toEqual(["Open a local folder", "Clone a repo", "Add later", "Continue"]);
	});

	it("never suggests a folder Orchestrator owns, such as another orchestrator's", () => {
		state.workspaces = [
			{ id: "p1", name: "api", path: "/src/api", kind: "local", sessions: [] },
			{ id: "nova", name: "Nova", path: "/home/.ao/projects/nova", kind: "local", sessions: [], rootManaged: true },
		];
		render(<Harness />);
		const choices = within(reposCard()).getAllByRole("button").map((button) => button.textContent);
		expect(choices).toContain("Bapi");
		expect(choices.some((choice) => choice?.includes("Nova"))).toBe(false);
	});

	it("doesn't suggest an orchestrator's own project as one of its repos", () => {
		state.workspaces = [
			{ id: "p1", name: "api", path: "/src/api", kind: "local", sessions: [] },
			{ id: "self", name: "Self", path: "/src/self", kind: "local", sessions: [] },
		];
		render(<Harness withBot={{ ...bot, id: "self", orchestrator: true } as Bot} />);
		const choices = within(reposCard()).getAllByRole("button").map((button) => button.textContent);
		expect(choices).toContain("Bapi");
		expect(choices.some((choice) => choice?.includes("Self"))).toBe(false);
	});

	it("picks several repos, by click, letter and a local folder, then saves them on Continue", async () => {
		render(<Harness />);
		const card = reposCard();
		const continueButton = within(card).getByRole("button", { name: "Continue" });
		expect(continueButton).toBeDisabled();
		await userEvent.click(within(card).getByRole("button", { name: /web/ }));
		card.focus();
		await userEvent.keyboard("b");
		expect(within(card).getByRole("button", { name: /api/ })).toHaveAttribute("aria-pressed", "true");
		await userEvent.click(within(card).getByRole("button", { name: /Open a local folder/ }));
		expect(within(card).getByRole("button", { name: /new/ })).toHaveAttribute("aria-pressed", "true");
		expect(replaceRepos).not.toHaveBeenCalled();
		await userEvent.click(continueButton);
		expect(replaceRepos).toHaveBeenCalledWith({ botId: "b1", repos: [{ path: "/src/web" }, { path: "/src/api" }, { path: "/src/new" }] });
		expect(latest).toMatchObject({ repos: { names: ["web", "api", "new"] }, done: true });
	});

	it("offers a self-hosted orchestrator its own machine's projects, folders and clone, checked by its daemon", async () => {
		render(<HostHarness />);
		const choices = within(reposCard()).getAllByRole("button").map((button) => button.textContent);
		// Neither this machine's projects nor its recent folders.
		expect(choices).toEqual(["Abox-api", "Open a folder on Box B", "Clone a repo", "Add later", "Continue"]);
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Open a folder on Box B" }));
		expect(checkRepo).toHaveBeenCalledWith("/src/new", "box-b");
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Continue" }));
		expect(replaceRepos).toHaveBeenCalled();
	});

	it("says a self-hosted orchestrator's clone uses that machine's Git credentials", async () => {
		render(<HostHarness />);
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Clone a repo" }));
		expect(screen.getByText("Private repositories use credentials already configured for Git on Box B.")).toBeInTheDocument();
	});

	it("sets up a self-hosted orchestrator's folder that isn't a Git repo yet, as on this computer", async () => {
		checkRepo.mockImplementation(async (path: string) => ({ path, name: "new", ready: false }));
		render(<HostHarness />);
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Open a folder on Box B" }));
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Continue" }));
		expect(await screen.findByText("Set up /src/new")).toBeInTheDocument();
		expect(replaceRepos).not.toHaveBeenCalled();
	});

	it("sets up a picked folder that isn't a Git repo on a remote before saving anything", async () => {
		checkRepo.mockImplementation(async (path: string) => ({ path, name: "new", ready: path !== "/src/new" }));
		render(<Harness />);
		await userEvent.click(within(reposCard()).getByRole("button", { name: /Open a local folder/ }));
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Continue" }));
		expect(await screen.findByText("Set up /src/new")).toBeInTheDocument();
		expect(replaceRepos).not.toHaveBeenCalled();
	});

	it("asks for a clone in two small cards: the link, then the folder, with Change on the link", async () => {
		render(<Harness />);
		await userEvent.click(within(reposCard()).getByRole("button", { name: /Clone a repo/ }));
		expect(openClone).not.toHaveBeenCalled();
		const linkCard = () => screen.getByRole("group", { name: "Which repo should I clone?" });
		expect(within(linkCard()).getByRole("button", { name: "Continue" })).toBeDisabled();
		await userEvent.type(within(linkCard()).getByRole("textbox"), "not a link");
		await userEvent.click(within(linkCard()).getByRole("button", { name: "Continue" }));
		expect(within(linkCard()).getByRole("alert")).toBeInTheDocument();
		await userEvent.clear(within(linkCard()).getByRole("textbox"));
		await userEvent.type(within(linkCard()).getByRole("textbox"), "https://github.com/acme/wed-flow.git");
		await userEvent.click(within(linkCard()).getByRole("button", { name: "Continue" }));
		// The link folds into a record and the folder question opens under it.
		const folderCard = screen.getByRole("group", { name: "Where should I clone it?" });
		expect(within(folderCard).getByText("Repository will be created at ~/ao/projects/wed-flow.")).toBeInTheDocument();
		expect(screen.getByText("https://github.com/acme/wed-flow.git")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Change" }));
		expect(within(linkCard()).getByRole("textbox")).toHaveValue("https://github.com/acme/wed-flow.git");
		// Back leaves the clone and the repos question returns.
		await userEvent.click(within(linkCard()).getByRole("button", { name: "Back" }));
		expect(reposCard()).toBeInTheDocument();
	});

	const cloneWedFlow = async () => {
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Clone a repo" }));
		await userEvent.type(screen.getByRole("textbox"), "https://github.com/acme/wed-flow.git{Enter}");
		await userEvent.click(screen.getByRole("button", { name: /~\/ao\/projects/ }));
	};

	it("picks nothing when a clone is cancelled while its folder is handed over", async () => {
		let handOver = () => {};
		const cleanup = vi.fn(() => new Promise<void>((resolve) => { handOver = resolve; }));
		clone.fake = { checkDestination: async () => ({ exists: false }), prepare: async () => ({ path: "/srv/wed-flow" }), cleanup };
		render(<HostHarness />);
		await cloneWedFlow();
		await waitFor(() => expect(cleanup).toHaveBeenCalled());
		await userEvent.click(screen.getByRole("button", { name: "Cancel clone" }));
		// Back at the folder question at once, and still there after the hand-over settles.
		expect(screen.getByRole("group", { name: "Where should I clone it?" })).toBeInTheDocument();
		await act(async () => handOver());
		expect(screen.getByRole("group", { name: "Where should I clone it?" })).toBeInTheDocument();
	});

	it("finishes a clone whose hand-over failed instead of cloning again", async () => {
		let prepared: object | null = null;
		const prepare = vi.fn(async () => (prepared = { path: "/srv/wed-flow" }));
		const cleanup = vi.fn().mockRejectedValueOnce(new Error("host dropped")).mockResolvedValue(undefined);
		clone.fake = { checkDestination: async () => ({ exists: false }), prepare, cleanup, matches: () => prepared !== null, current: () => prepared };
		render(<HostHarness />);
		await cloneWedFlow();
		await screen.findByRole("alert");
		await userEvent.click(screen.getByRole("button", { name: "Continue" }));
		await userEvent.click(screen.getByRole("button", { name: /~\/ao\/projects/ }));
		await waitFor(() => expect(within(reposCard()).getByRole("button", { name: /wed-flow/ })).toBeInTheDocument());
		expect(prepare).toHaveBeenCalledTimes(1);
	});

	it("finishes with Add later, saving nothing", async () => {
		render(<Harness />);
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Add later" }));
		expect(latest).toEqual({ repos: { later: true }, done: true });
		expect(replaceRepos).not.toHaveBeenCalled();
	});

	it("clears repos picked before a Change when the answer becomes Add later", async () => {
		render(<Harness withBot={{ ...bot, repos: [usedRepo("/src/web", "web", "2026-11-30T00:00:00Z")] }} />);
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Add later" }));
		expect(replaceRepos).toHaveBeenCalledWith({ botId: "b1", repos: [] });
		expect(latest).toMatchObject({ repos: { later: true }, done: true });
	});

	it("keeps an answer as a card with its repos and Change, which reopens the question", async () => {
		render(<Harness initial={{ repos: { names: ["web"] }, done: false }} />);
		const answers = screen.getByRole("list", { name: "Setup answers" });
		expect(answers).toHaveTextContent(REPOS_QUESTION);
		expect(answers).toHaveTextContent("web");
		await userEvent.click(within(answers).getByRole("button", { name: "Change" }));
		expect(reposCard()).toBeInTheDocument();
		expect(latest.repos).toBeUndefined();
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

	it("flags a picked folder that can never be a repo on its row, and holds Continue until it is unpicked", async () => {
		checkRepo.mockImplementation(async (path: string) => {
			if (path === "/src/api") throw { code: "BOT_FOLDER_HOLDS_REPOS", message: "this folder has git repos inside it; add those repos instead: web" };
			return { path, name: path.split("/").pop(), ready: true };
		});
		render(<Harness />);
		const card = reposCard();
		await userEvent.click(within(card).getByRole("button", { name: /^api/ }));
		const warning = await within(card).findByRole("button", { name: /this folder has git repos inside it/ });
		expect(warning).toBeInTheDocument();
		expect(within(card).getByRole("button", { name: "Continue" })).toBeDisabled();
		await userEvent.click(within(card).getByRole("button", { name: /^api/ }));
		expect(within(card).queryByRole("button", { name: /this folder has git repos inside it/ })).not.toBeInTheDocument();
	});

	it("moves focus with the arrow keys so Enter picks the highlighted repo, leaving the footer's buttons alone", async () => {
		render(<Harness />);
		const card = reposCard();
		const web = within(card).getByRole("button", { name: /^web/ });
		const api = within(card).getByRole("button", { name: /^api/ });
		web.focus();
		await userEvent.keyboard("{ArrowDown}");
		expect(api).toHaveFocus();
		await userEvent.keyboard("{Enter}");
		expect(api).toHaveAttribute("aria-pressed", "true");
		expect(web).toHaveAttribute("aria-pressed", "false");
		const later = within(card).getByRole("button", { name: "Add later" });
		later.focus();
		await userEvent.keyboard("{ArrowDown}");
		expect(later).toHaveFocus();
		// Nor does a letter pick a repo from there.
		await userEvent.keyboard("a");
		expect(web).toHaveAttribute("aria-pressed", "false");
	});

	it("marks a folder the daemon refuses, and leaves any other failed check to Continue, which checks again", async () => {
		checkRepo
			.mockRejectedValueOnce({ code: "BOT_FOLDER_NESTED_REPOS", message: "It holds other repos" })
			.mockRejectedValueOnce({ code: "INTERNAL", message: "The daemon is restarting" });
		render(<Harness />);
		const card = () => reposCard();
		await userEvent.click(within(card()).getByRole("button", { name: /^web/ }));
		expect(await within(card()).findByRole("button", { name: /It holds other repos/ })).toBeInTheDocument();
		expect(within(card()).getByRole("button", { name: "Continue" })).toBeDisabled();
		await userEvent.click(within(card()).getByRole("button", { name: /^web/ }));
		await userEvent.click(within(card()).getByRole("button", { name: /^api/ }));
		await act(async () => undefined);
		expect(within(card()).queryByRole("button", { name: /restarting/ })).not.toBeInTheDocument();
		await userEvent.click(within(card()).getByRole("button", { name: "Continue" }));
		expect(checkRepo).toHaveBeenLastCalledWith("/src/api", undefined);
		expect(replaceRepos).toHaveBeenCalledWith({ botId: "b1", repos: [{ path: "/src/api" }] });
	});

	it("ignores an older check of a folder that settles after a newer one", async () => {
		const settle: ((ok: boolean) => void)[] = [];
		checkRepo.mockImplementation((path: string) => new Promise((resolve, reject) => {
			settle.push((ok) => (ok ? resolve({ path, name: "api", ready: true }) : reject({ code: "BOT_REPO_INVALID", message: "nested repos" })));
		}));
		render(<Harness />);
		const api = () => within(reposCard()).getByRole("button", { name: /^api/ });
		await userEvent.click(api());
		await userEvent.click(api());
		await userEvent.click(api());
		await act(async () => {
			settle[1](true);
			settle[0](false);
		});
		expect(within(reposCard()).queryByRole("button", { name: /nested repos/ })).not.toBeInTheDocument();
		expect(within(reposCard()).getByRole("button", { name: "Continue" })).toBeEnabled();
	});

	it("keeps where a set-up folder went when saving fails, so a retry still names it", async () => {
		checkRepo.mockImplementation(async (path: string) => ({ path, name: "new", ready: path !== "/src/new" }));
		replaceRepos.mockRejectedValueOnce({ code: "INTERNAL", message: "Couldn't save" });
		render(<Harness />);
		await userEvent.click(within(reposCard()).getByRole("button", { name: /Open a local folder/ }));
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Continue" }));
		await userEvent.click(await screen.findByRole("button", { name: "finish repo setup" }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Couldn't save");
		// Set up now, the folder checks ready; the retry still carries where it went.
		checkRepo.mockImplementation(async (path: string) => ({ path, name: "new", ready: true }));
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Continue" }));
		expect(latest).toMatchObject({
			repos: { names: ["new"], paths: ["/src/new"], onGitHub: [{ path: "/src/new", repository: "me/new", url: "https://github.com/me/new", private: true }] },
			done: true,
		});
	});

	it("keeps where a set-up folder went when another folder is swapped out after it", async () => {
		checkRepo.mockImplementation(async (path: string) => ({ path, name: "new", ready: false }));
		render(<Harness />);
		await userEvent.click(within(reposCard()).getByRole("button", { name: /^api/ }));
		await userEvent.click(within(reposCard()).getByRole("button", { name: /Open a local folder/ }));
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Continue" }));
		await userEvent.click(await screen.findByRole("button", { name: "pick another for the last" }));
		// api is set up now and checks ready; the save still names where it went.
		checkRepo.mockImplementation(async (path: string) => ({ path, name: "api", ready: true }));
		await userEvent.click(within(reposCard()).getByRole("button", { name: "Continue" }));
		expect(latest).toMatchObject({
			repos: { paths: ["/src/api"], onGitHub: [{ path: "/src/api", repository: "me/new", url: "https://github.com/me/new", private: true }] },
			done: true,
		});
	});

	it("matches GitHub details to the folder, not its name, and leaves out a visibility nobody reported", () => {
		render(<Harness initial={{ repos: { names: ["notes", "notes"], paths: ["/a/notes", "/b/notes"], onGitHub: [{ path: "/b/notes", name: "notes", repository: "me/notes", url: "https://github.com/me/notes" }] }, done: true }} />);
		const answers = screen.getByRole("list", { name: "Setup answers" });
		expect(within(answers).getAllByRole("button", { name: "Open on GitHub" })).toHaveLength(1);
		expect(answers).toHaveTextContent("On GitHub as me/notes");
		expect(answers).not.toHaveTextContent(/Private|Public/);
	});

	it("says where a set-up repo went on its answer, with Open on GitHub", () => {
		render(<Harness initial={{ repos: { names: ["web", "notes"], onGitHub: [{ name: "notes", repository: "me/notes", url: "https://github.com/me/notes", private: true }] }, done: true }} />);
		const answers = screen.getByRole("list", { name: "Setup answers" });
		expect(answers).toHaveTextContent("On GitHub as me/notes · Private");
		expect(within(answers).getAllByRole("button", { name: "Open on GitHub" })).toHaveLength(1);
		expect(within(answers).queryByRole("button", { name: "Change" })).toBeInTheDocument();
	});

});
