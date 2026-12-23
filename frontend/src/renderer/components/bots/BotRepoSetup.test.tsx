import { act, render, renderHook, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RepoCheck as BotRepoCheck, RepoPlan as BotRepoPlan, RepoSetupInput as BotRepoSetupInput, RepoSetupProgress as BotRepoSetupProgress, RepoSetupResult as BotRepoSetupResult } from "../../hooks/useRepoSetup";

const { checkRepo, plans, apply, openExternal, state } = vi.hoisted(() => ({
	checkRepo: vi.fn(),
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
	checkRepo,
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tanstack/react-query")>()),
	useQueryClient: () => ({ invalidateQueries: vi.fn() }),
}));
vi.mock("../../lib/bridge", () => ({ aoBridge: { app: { openExternal } } }));

type Apply = (input: BotRepoSetupInput, onProgress: (progress: BotRepoSetupProgress) => void) => Promise<BotRepoSetupResult>;

import type { BotView } from "./bot-ops";
import { BotRepoSetupQueue, useBotRepoAdd } from "./BotRepoSetup";

const notGit = (path: string, name: string, owners = ["me", "acme"]): BotRepoCheck => ({
	path,
	name,
	ready: false,
	owners,
	gaps: [{
		id: "not_git",
		options: [
			{ id: "create_github", recommended: true, inputs: [
				{ id: "owner", kind: "owner" },
				{ id: "name", kind: "text", default: name },
				{ id: "visibility", kind: "choice", default: "private", choices: ["private", "public"] },
			] },
			{ id: "pick_other" },
		],
	}],
});

const pushed = (path: string, name: string, repository: string): BotRepoSetupResult => ({
	repository,
	url: `https://github.com/${repository}`,
	steps: [
		{ id: "git_init", detail: path },
		{ id: "gitignore" },
		{ id: "first_commit", detail: "214" },
		{ id: "github_created", detail: "private" },
		{ id: "pushed", detail: "main" },
	],
	check: { path, name, ready: true },
});

it("saves nothing when an add is cancelled during the folder's check", async () => {
	let checked = (_check: BotRepoCheck) => {};
	checkRepo.mockReturnValue(new Promise<BotRepoCheck>((resolve) => { checked = resolve; }));
	const save = vi.fn();
	const { result } = renderHook(() => useBotRepoAdd({ repos: [] } as unknown as BotView, save));
	const controller = new AbortController();
	await act(async () => {
		const adding = result.current.add("/srv/api", controller.signal);
		controller.abort();
		checked({ path: "/srv/api", name: "api", ready: true });
		await adding;
	});
	expect(save).not.toHaveBeenCalled();
});

it("saves the folders that are ready beside the repos there now, and reports the one that can't join", async () => {
	checkRepo.mockReset().mockImplementation(async (path: string) => {
		if (path === "/srv/nested") throw { code: "REPO_FOLDER_NESTED_REPOS", message: "It holds other repos." };
		return { path, name: path, ready: true };
	});
	const save = vi.fn().mockResolvedValue(undefined);
	const { result } = renderHook(() => useBotRepoAdd({ repos: [{ path: "/srv/api" }] } as unknown as BotView, save));
	let failure: unknown;
	await act(async () => {
		await result.current.addFolders(["/srv/api", "/srv/web", "/srv/nested", "/srv/docs", "/srv/web"]).catch((error: unknown) => { failure = error; });
	});
	expect(save.mock.calls).toEqual([[["/srv/api", "/srv/web", "/srv/docs"]]]);
	expect((failure as Error).message).toBe("/srv/nested: It holds other repos.");

	// The only one left to save fails too: both lines still name their folder.
	save.mockRejectedValue(new Error("Same origin as another repo."));
	await act(async () => {
		await result.current.addFolders(["/srv/web", "/srv/nested"]).catch((error: unknown) => { failure = error; });
	});
	expect((failure as Error).message).toBe("/srv/web: Same origin as another repo.\n/srv/nested: It holds other repos.");
});

describe("BotRepoSetupQueue", () => {
	beforeEach(() => {
		plans.mockReset();
		apply.mockReset();
		openExternal.mockReset();
		state.plan = {
			repository: "me/scratch",
			private: true,
			newCommit: true,
			includedFiles: 214,
			includedBytes: 1000,
			included: [{ name: "src", dir: true, files: 200 }],
			leftOut: [{ name: "node_modules", dir: true, files: 900 }, { name: ".env.local", dir: false, files: 1, secret: true }],
			gitignore: "node_modules/\n.env.local\n",
			steps: ["git_init", "gitignore", "first_commit", "github_created", "pushed"],
			secrets: [],
		};
	});

	it("asks how to set up a folder as a lettered setup card, recommending GitHub", () => {
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		const card = screen.getByRole("group", { name: "scratch isn't a Git repo yet, and it isn't on GitHub." });
		expect(card).toHaveAttribute("data-setup-question");
		const [create, other] = within(card).getAllByRole("button");
		expect(create).toHaveTextContent("ACreate a GitHub repo and push itRecommended");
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

	it("reviews the first commit, then creates and pushes with the chosen owner, name and visibility", async () => {
		const onReady = vi.fn();
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={onReady} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		const review = screen.getByRole("group", { name: "Review before pushing scratch" });
		expect(review).toHaveTextContent("214 files in the first commit");
		expect(review).toHaveTextContent("node_modules/");
		expect(review).toHaveTextContent(".env.localmay hold secrets");
		expect(within(review).getByRole("switch", { name: /Add a .gitignore/ })).toBeChecked();
		expect(within(review).getByRole("combobox", { name: "Owner" })).toHaveTextContent("me");
		expect(plans).toHaveBeenLastCalledWith({ path: "/src/scratch", option: "create_github", owner: "me", name: "scratch", private: true, gitignore: true }, true);

		const name = within(review).getByRole("textbox", { name: "Name" });
		await userEvent.clear(name);
		await userEvent.type(name, "proto");
		await userEvent.click(within(review).getByRole("switch", { name: /Add a .gitignore/ }));
		await userEvent.click(within(review).getByRole("button", { name: "Create and push" }));
		expect(apply).toHaveBeenCalledWith(
			{ path: "/src/scratch", option: "create_github", owner: "me", name: "proto", private: true, gitignore: false, pushSecrets: false },
			expect.any(Function),
			undefined,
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
		await userEvent.click(screen.getByRole("button", { name: "Create and push" }));

		const running = screen.getByRole("group", { name: "Setting up scratch…" });
		const state = () => [...running.querySelectorAll("[data-step]")].map((row) => `${row.getAttribute("data-step")}:${row.getAttribute("data-state")}`);
		expect(state()).toEqual(["git_init:pending", "gitignore:pending", "first_commit:pending", "github_created:pending", "pushed:pending"]);
		expect(running).toHaveTextContent("Set up Git in /src/scratch");
		expect(running).toHaveTextContent("Create me/scratch on GitHub · private");
		expect(running).toHaveTextContent("First commit · 214 files");

		act(() => {
			report({ step: "git_init", state: "running" });
			report({ step: "git_init", state: "done" });
			report({ step: "gitignore", state: "running" });
		});
		expect(state()).toEqual(["git_init:done", "gitignore:running", "first_commit:pending", "github_created:pending", "pushed:pending"]);
		expect(onReady).not.toHaveBeenCalled();

		expect(running).toHaveTextContent("me/scratch · Private");

		await act(async () => finish(pushed("/src/scratch", "scratch", "me/scratch")));
		// One box at a time: the card goes once its folder is set up, and the caller hears where it went.
		expect(screen.queryByRole("group")).not.toBeInTheDocument();
		expect(onReady).toHaveBeenCalledTimes(1);
		expect(onReady).toHaveBeenCalledWith([{ path: "/src/scratch", name: "scratch", repository: "me/scratch", url: "https://github.com/me/scratch", private: true }]);
	});

	it("sets up several folders one at a time, one card on screen, then reports ready", async () => {
		apply.mockImplementation((async (input) => pushed(input.path, input.name ?? "", `${input.owner}/${input.name}`)) as Apply);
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
		await userEvent.click(screen.getByRole("button", { name: "Create and push" }));
		expect(await screen.findByRole("group", { name: "notes isn't a Git repo yet, and it isn't on GitHub." })).toBeInTheDocument();
		expect(screen.getAllByRole("group")).toHaveLength(1);
		expect(onReady).not.toHaveBeenCalled();

		await userEvent.keyboard("a");
		await userEvent.click(screen.getByRole("button", { name: "Create and push" }));
		await vi.waitFor(() => expect(onReady).toHaveBeenCalledTimes(1));
		expect(onReady.mock.calls[0][0].map((repo: { name: string }) => repo.name)).toEqual(["scratch", "notes"]);
		expect(screen.queryByRole("group")).not.toBeInTheDocument();
	});

	it("marks the step that failed, shows the daemon's reason, and can try again or go back", async () => {
		apply.mockImplementationOnce((async (_input, onProgress) => {
			onProgress({ step: "git_init", state: "running" });
			onProgress({ step: "git_init", state: "done" });
			onProgress({ step: "github_created", state: "running" });
			throw { code: "BOT_FOLDER_REMOTE_CREATE_FAILED", message: "gh: name already exists on this account" };
		}) as Apply);
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		await userEvent.click(screen.getByRole("button", { name: "Create and push" }));
		const failed = await screen.findByRole("group", { name: "Couldn't finish setting up scratch" });
		expect(within(failed).getByRole("alert")).toHaveTextContent("gh: name already exists on this account");
		expect(failed.querySelector("[data-step='git_init']")).toHaveAttribute("data-state", "done");
		expect(failed.querySelector("[data-step='github_created']")).toHaveAttribute("data-state", "failed");

		apply.mockImplementationOnce((async (input) => pushed(input.path, "scratch", "me/scratch")) as Apply);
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
		await userEvent.click(screen.getByRole("button", { name: "Create and push" }));
		await userEvent.click(await screen.findByRole("button", { name: "Back" }));
		expect(screen.getByRole("group", { name: "Review before pushing scratch" })).toBeInTheDocument();
	});

	it("lists secret-looking files that would be pushed and needs a yes before pushing them", async () => {
		state.plan = { ...state.plan!, secrets: ["api/.env", "certs/server.pem"] };
		apply.mockImplementation((async (input) => pushed(input.path, "scratch", "me/scratch")) as Apply);
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		const review = screen.getByRole("group", { name: "Review before pushing scratch" });
		const warning = review.querySelector("[data-bot-repo-secrets]") as HTMLElement;
		expect(warning).toHaveTextContent("2 files look like they hold secrets and would be pushed");
		expect(within(warning).getAllByRole("listitem").map((item) => item.textContent)).toEqual(["api/.env", "certs/server.pem"]);
		const create = within(review).getByRole("button", { name: "Create and push" });
		expect(create).toBeDisabled();

		await userEvent.click(within(review).getByRole("checkbox", { name: "Push these files anyway" }));
		expect(create).toBeEnabled();
		await userEvent.click(create);
		expect(apply).toHaveBeenCalledWith(expect.objectContaining({ pushSecrets: true }), expect.any(Function), undefined);
	});

	it("warns that a public repo shows the secrets to anyone, and points at the .gitignore when it's unticked", async () => {
		state.plan = { ...state.plan!, secrets: ["api/.env"] };
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		const review = screen.getByRole("group", { name: "Review before pushing scratch" });
		await userEvent.click(within(review).getByRole("switch", { name: /Add a .gitignore/ }));
		const warning = review.querySelector("[data-bot-repo-secrets]") as HTMLElement;
		expect(warning).toHaveTextContent("Tick Add a .gitignore to leave them out.");
		expect(warning).toHaveTextContent("Anyone with access to the repo could read them");
	});

	it("asks for the owner when gh lists none, and waits for it before previewing", async () => {
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch", []) }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		const review = screen.getByRole("group", { name: "Review before pushing scratch" });
		expect(review).toHaveTextContent("The GitHub CLI isn't signed in.");
		expect(within(review).getByRole("button", { name: "Create and push" })).toBeDisabled();
		expect(plans).toHaveBeenLastCalledWith(expect.objectContaining({ owner: "" }), false);
		await userEvent.type(within(review).getByRole("textbox", { name: "Owner" }), "acme");
		expect(plans).toHaveBeenLastCalledWith(expect.objectContaining({ owner: "acme" }), true);
		expect(within(review).getByRole("button", { name: "Create and push" })).toBeEnabled();
	});

	it("goes back to the choices from the review", async () => {
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		await userEvent.click(screen.getByRole("button", { name: "Back" }));
		expect(screen.getByRole("group", { name: "scratch isn't a Git repo yet, and it isn't on GitHub." })).toBeInTheDocument();
	});
});
