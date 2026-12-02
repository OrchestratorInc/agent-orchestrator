import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BotRepoCheck, BotRepoPlan, BotRepoSetupInput, BotRepoSetupResult } from "../../hooks/useBots";

const { plans, apply, state } = vi.hoisted(() => ({
	plans: vi.fn(),
	apply: vi.fn(),
	state: { plan: undefined as BotRepoPlan | undefined, pending: false },
}));

vi.mock("../../hooks/useBots", () => ({
	useBotRepoPlan: (input: BotRepoSetupInput, enabled: boolean) => {
		plans(input, enabled);
		return { data: enabled ? state.plan : undefined, isError: false, error: null };
	},
	useApplyBotRepoSetup: () => ({ mutate: apply, isPending: state.pending }),
}));

import { BotRepoSetupQueue } from "./BotRepoSetup";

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

describe("BotRepoSetupQueue", () => {
	beforeEach(() => {
		plans.mockReset();
		apply.mockReset();
		state.pending = false;
		state.plan = {
			repository: "me/scratch",
			private: true,
			newCommit: true,
			includedFiles: 214,
			includedBytes: 1000,
			included: [{ name: "src", dir: true, files: 200 }],
			leftOut: [{ name: "node_modules", dir: true, files: 900 }, { name: ".env.local", dir: false, files: 1, secret: true }],
			gitignore: "node_modules/\n.env.local\n",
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
		expect(onPickOther).toHaveBeenCalledWith("/src/scratch");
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
		expect(within(review).getByRole("checkbox", { name: "Add a .gitignore" })).toBeChecked();
		expect(within(review).getByRole("combobox", { name: "Owner" })).toHaveTextContent("me");
		expect(plans).toHaveBeenLastCalledWith({ path: "/src/scratch", option: "create_github", owner: "me", name: "scratch", private: true, gitignore: true }, true);

		const name = within(review).getByRole("textbox", { name: "Name" });
		await userEvent.clear(name);
		await userEvent.type(name, "proto");
		await userEvent.click(within(review).getByRole("checkbox", { name: "Add a .gitignore" }));
		await userEvent.click(within(review).getByRole("button", { name: "Create and push" }));
		expect(apply).toHaveBeenCalledWith(
			{ path: "/src/scratch", option: "create_github", owner: "me", name: "proto", private: true, gitignore: false },
			expect.anything(),
		);
		expect(onReady).not.toHaveBeenCalled();
	});

	it("sets up several folders one at a time, keeps a record of each, then reports ready", async () => {
		apply.mockImplementation((input: BotRepoSetupInput, { onSuccess }: { onSuccess: (result: BotRepoSetupResult) => void }) =>
			onSuccess(pushed(input.path, input.name ?? "", `${input.owner}/${input.name}`)));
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
		expect(screen.getByText("scratch is on GitHub")).toBeInTheDocument();
		expect(screen.getByText("me/scratch")).toBeInTheDocument();
		expect(screen.getByText("Made it a Git repo on main · Added a .gitignore · Committed 214 files · Created me/scratch, private · Pushed main")).toBeInTheDocument();
		expect(onReady).not.toHaveBeenCalled();
		expect(screen.getByRole("group", { name: "notes isn't a Git repo yet, and it isn't on GitHub." })).toBeInTheDocument();

		await userEvent.keyboard("a");
		await userEvent.click(screen.getByRole("button", { name: "Create and push" }));
		expect(onReady).toHaveBeenCalledTimes(1);
	});

	it("keeps the review open with the daemon's reason when pushing fails", async () => {
		apply.mockImplementation((_input: BotRepoSetupInput, { onError }: { onError: (error: unknown) => void }) =>
			onError({ code: "BOT_FOLDER_REMOTE_CREATE_FAILED", message: "gh: name already exists on this account" }));
		render(<BotRepoSetupQueue items={[{ path: "/src/scratch", check: notGit("/src/scratch", "scratch") }]} onReady={vi.fn()} onPickOther={vi.fn()} />);
		await userEvent.keyboard("a");
		await userEvent.click(screen.getByRole("button", { name: "Create and push" }));
		expect(screen.getByRole("alert")).toHaveTextContent("gh: name already exists on this account");
		expect(screen.getByRole("group", { name: "Review before pushing scratch" })).toBeInTheDocument();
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
