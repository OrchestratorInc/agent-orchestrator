import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoCheck as BotRepoCheck, RepoPlan as BotRepoPlan, RepoSetupInput as BotRepoSetupInput, RepoSetupProgress as BotRepoSetupProgress, RepoSetupResult as BotRepoSetupResult } from "../../hooks/useRepoSetup";

const { plans, apply, openExternal, state } = vi.hoisted(() => ({
	plans: vi.fn(),
	apply: vi.fn(),
	openExternal: vi.fn(),
	state: { plan: undefined as BotRepoPlan | undefined },
}));

vi.mock("../../hooks/useRepoSetup", () => ({
	useRepoPlan: (input: BotRepoSetupInput, enabled: boolean) => {
		plans(input, enabled);
		return { data: enabled ? state.plan : undefined, isError: false, error: null, isFetching: false };
	},
	applyRepoSetup: apply,
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-query")>()),
	useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { openExternal } } }));

type Apply = (input: BotRepoSetupInput, onProgress: (progress: BotRepoSetupProgress) => void) => Promise<BotRepoSetupResult>;

import { BotRepoSetupQueue } from "./BotRepoSetup";

const notGit = (path: string, name: string, owners = ["me", "acme"]): BotRepoCheck => ({
	path,
	name,
	ready: false,
	owners,
	gaps: [{
		id: "not_git",
		options: [
			{ id: "init_local", recommended: true },
			{ id: "pick_other" },
		],
	}],
});

const initialized = (path: string, name: string, repository: string): BotRepoSetupResult => ({
	repository,

	steps: [
		{ id: "git_init", detail: path },
		{ id: "gitignore" },
		{ id: "first_commit", detail: "214" },


	],
	check: { path, name, ready: true },
});

describe("BotRepoSetupQueue", () => {
	beforeEach(() => {
		plans.mockReset();
		apply.mockReset();
		openExternal.mockReset();
		state.plan = {
			repository: "scratch",
			private: true,
			newCommit: true,
			includedFiles: 214,
			includedBytes: 1000,
			included: [{ name: "src", dir: true, files: 200 }],
			leftOut: [{ name: "node_modules", dir: true, files: 900 }, { name: ".env.local", dir: false, files: 1, secret: true }],
			gitignore: "node_modules/\n.env.local\n",
			steps: ["git_init", "gitignore", "first_commit"],
			secrets: [],
		};
	});

	it("asks how to set up a folder as a lettered setup card, offering local setup", () => {
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		const card = screen.getByRole("group", { name: "scratch isn't a Git repo yet." });
		expect(card).toHaveAttribute("data-setup-question");
		const [create, other] = within(card).getAllByRole("button");
		expect(create).toHaveTextContent("AInitialize Git locallyRecommended");
		expect(other).toHaveTextContent("BPick another repo");
	});

	it("swaps a folder for another with B", async () => {
		const onPickOther = vi.fn();
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={onPickOther} />);
		await userEvent.keyboard("b");
		// Nothing was set up before it, so no finished folders come back with it.
		expect(onPickOther).toHaveBeenCalledWith("/src/scratch", []);
		expect(apply).not.toHaveBeenCalled();
	});

	it("reviews the first commit, then creates a local repository with the reviewed settings", async () => {
		const onReady = vi.fn();
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={onReady} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		const review = screen.getByRole("group", { name: "Review the first commit for scratch" });
		expect(review).toHaveTextContent("214 files in the first commit");
		expect(review).toHaveTextContent("node_modules/");
		expect(review).toHaveTextContent(".env.localmay hold secrets");
		expect(within(review).getByRole("switch", { name: /Add a .gitignore/ })).toBeChecked();
		expect(within(review).queryByRole("combobox")).not.toBeInTheDocument();
		expect(plans).toHaveBeenLastCalledWith({ path: "/src/scratch", option: "init_local", gitignore: true }, true);
		await userEvent.click(within(review).getByRole("switch", { name: /Add a .gitignore/ }));
		await userEvent.click(within(review).getByRole("button", { name: "Create local repository" }));
		expect(apply).toHaveBeenCalledWith(
			{ path: "/src/scratch", option: "init_local", gitignore: false, pushSecrets: false },
			expect.any(Function),
		);
		expect(onReady).not.toHaveBeenCalled();
	});

	it("ticks off each step as the daemon reports it, then gives way and reports where it went", async () => {
		let report: (progress: BotRepoSetupProgress) => void = () => undefined;
		let finish: (result: BotRepoSetupResult) => void = () => undefined;
		apply.mockImplementation(((_input, onProgress) => {
			report = onProgress;
			return new Promise<BotRepoSetupResult>((resolve) => { finish = resolve; });
		}) as Apply);
		const onReady = vi.fn();
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={onReady} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		await userEvent.click(screen.getByRole("button", { name: "Create local repository" }));

		const running = screen.getByRole("group", { name: "Setting up scratch…" });
		const state = () => [...running.querySelectorAll("[data-step]")].map((row) => `${row.getAttribute("data-step")}:${row.getAttribute("data-state")}`);
		expect(state()).toEqual(["git_init:pending", "gitignore:pending", "first_commit:pending"]);
		expect(running).toHaveTextContent("Set up Git in /src/scratch");

		expect(running).toHaveTextContent("First commit · 214 files");

		act(() => {
			report({ step: "git_init", state: "running" });
			report({ step: "git_init", state: "done" });
			report({ step: "gitignore", state: "running" });
		});
		expect(state()).toEqual(["git_init:done", "gitignore:running", "first_commit:pending"]);
		expect(onReady).not.toHaveBeenCalled();


		await act(async () => finish(initialized("/src/scratch", "scratch", "scratch")));
		// One box at a time: the card goes once its folder is set up, and the caller hears where it went.
		expect(screen.queryByRole("group")).not.toBeInTheDocument();
		expect(onReady).toHaveBeenCalledTimes(1);
		expect(onReady).toHaveBeenCalledWith([{ path: "/src/scratch", name: "scratch", repository: "scratch" }]);
	});

	it("sets up several folders one at a time, one card on screen, then reports ready", async () => {
		apply.mockImplementation((async (input) => initialized(input.path, "scratch", "scratch")) as Apply);
		const onReady = vi.fn();
		render(
			<BotRepoSetupQueue
				items={[
					{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") },
					{ path: "/src/notes", check: notGit("/src/notes", "notes") },
				]}
				onReady={onReady}
				onPickOther={vi.fn()}
			/>,
		);
		await userEvent.keyboard("a");
		await userEvent.click(screen.getByRole("button", { name: "Create local repository" }));
		expect(await screen.findByRole("group", { name: "notes isn't a Git repo yet." })).toBeInTheDocument();
		expect(screen.getAllByRole("group")).toHaveLength(1);
		expect(onReady).not.toHaveBeenCalled();

		await userEvent.keyboard("a");
		await userEvent.click(screen.getByRole("button", { name: "Create local repository" }));
		await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
		expect(onReady.mock.calls[0][0].map((repo: { name: string }) => repo.name)).toEqual(["scratch", "notes"]);
		expect(screen.queryByRole("group")).not.toBeInTheDocument();
	});

	it("marks the step that failed, shows the daemon's reason, and can try again or go back", async () => {
		apply.mockImplementationOnce((async (_input, onProgress) => {
			onProgress({ step: "git_init", state: "running" });
			onProgress({ step: "git_init", state: "done" });
			onProgress({ step: "first_commit", state: "running" });
			throw { code: "BOT_FOLDER_REMOTE_CREATE_FAILED", message: "Cannot write the first commit" };
		}) as Apply);
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		await userEvent.click(screen.getByRole("button", { name: "Create local repository" }));
		const failed = await screen.findByRole("group", { name: "Couldn't finish setting up scratch" });
		expect(within(failed).getByRole("alert")).toHaveTextContent("Cannot write the first commit");
		expect(failed.querySelector("[data-step='git_init']")).toHaveAttribute("data-state", "done");
		expect(failed.querySelector("[data-step='first_commit']")).toHaveAttribute("data-state", "failed");

		apply.mockImplementationOnce((async (input) => initialized(input.path, "scratch", "scratch")) as Apply);
		await userEvent.click(within(failed).getByRole("button", { name: "Try again" }));
		await vi.waitFor(() => expect(screen.queryByRole("group")).not.toBeInTheDocument());
		expect(apply).toHaveBeenCalledTimes(2);
	});

	it("goes back to the review from a failed setup", async () => {
		apply.mockImplementation((async () => {
			throw { code: "BOT_FOLDER_REMOTE_PUSH_FAILED", message: "push rejected" };
		}) as Apply);
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		await userEvent.click(screen.getByRole("button", { name: "Create local repository" }));
		await userEvent.click(await screen.findByRole("button", { name: "Back" }));
		expect(screen.getByRole("group", { name: "Review the first commit for scratch" })).toBeInTheDocument();
	});

	it("requires confirmation before committing potential secrets", async () => {
		state.plan = { ...state.plan!, secrets: ["api/.env", "certs/server.pem"] };
		apply.mockImplementation((async (input) => initialized(input.path, "scratch", "scratch")) as Apply);
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		const review = screen.getByRole("group", { name: "Review the first commit for scratch" });
		const warning = review.querySelector("[data-bot-repo-secrets]") as HTMLElement;
		expect(warning).toHaveTextContent("2 files may contain secrets");
		expect(within(warning).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["api/.env", "certs/server.pem"]);
		const create = within(review).getByRole("button", { name: "Create local repository" });
		expect(create).toBeDisabled();

		await userEvent.click(within(review).getByRole("checkbox", { name: "Include these files in the local commit" }));
		expect(create).toBeEnabled();
		await userEvent.click(create);
		expect(apply).toHaveBeenCalledWith(expect.objectContaining({ pushSecrets: true }), expect.any(Function));
	});

	it("points at the .gitignore when it's unticked", async () => {
		state.plan = { ...state.plan!, secrets: ["api/.env"] };
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		const review = screen.getByRole("group", { name: "Review the first commit for scratch" });
		await userEvent.click(within(review).getByRole("switch", { name: /Add a .gitignore/ }));
		const warning = review.querySelector("[data-bot-repo-secrets]") as HTMLElement;
		expect(warning).toHaveTextContent("Tick Add a .gitignore to leave them out.");
		expect(warning).toHaveTextContent("Anyone with access to the repo could read them");
	});

	it("previews a local commit without a GitHub identity", async () => {
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch", []) }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		expect(plans).toHaveBeenLastCalledWith({path: "/src/scratch", option: "init_local", gitignore: true}, true);
		expect(screen.queryByText(/GitHub/)).not.toBeInTheDocument();
	});

	it("goes back to the choices from the review", async () => {
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByRole("group", { name: "scratch isn't a Git repo yet." })).toBeInTheDocument();
	});
});
