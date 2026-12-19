import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";

const { replace, checkRepo } = vi.hoisted(() => ({ replace: vi.fn(), checkRepo: vi.fn() }));

vi.mock("../../hooks/useBots", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useBots")>()),
	useReplaceBotRepos: () => ({ mutateAsync: replace, isPending: false }),
	useUpdateBot: () => ({ mutate: vi.fn(), isPending: false, error: null }),
	useBotSessions: () => ({ data: [] }),
	useBots: () => ({ data: [] }),
}));
vi.mock("../../hooks/useRepoSetup", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../hooks/useRepoSetup")>()),
	checkRepo,
}));
vi.mock("./BotRepoAdder", () => ({
	BotRepoAdder: ({ onAdd, disabled }: { onAdd: (path: string) => Promise<unknown>; disabled?: boolean }) => (
		<button type="button" disabled={disabled} onClick={() => void onAdd("/src/test")}>Repo</button>
	),
}));

import { BotRepoTray } from "./BotRepoTray";
import { type BotOps, BotOpsProvider, StandaloneBotOpsProvider } from "./bot-ops";

const bot: Bot = {
	id: "b1",
	name: "Bot",
	color: "teal",
	objective: "Ship it",
	runtime: "local",
	homeSessionId: "home-1",
	settings: { version: 1 },
	repos: [{ id: "r1", name: "gritgirl", path: "/src/gritgirl", addedAt: "2026-11-01T00:00:00Z", setup: {} }],
	createdAt: "2026-11-01T00:00:00Z",
	updatedAt: "2026-11-01T00:00:00Z",
};

describe("BotRepoTray", () => {
	beforeEach(() => {
		replace.mockReset().mockResolvedValue(undefined);
		checkRepo.mockReset();
	});

	it("adds a ready folder at once", async () => {
		checkRepo.mockResolvedValue({ path: "/src/test", name: "test", ready: true });
		render(<StandaloneBotOpsProvider bot={bot}><BotRepoTray bot={bot} /></StandaloneBotOpsProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Repo" }));
		expect(replace).toHaveBeenCalledWith({ botId: "b1", repos: [{ name: "gritgirl", path: "/src/gritgirl", setup: {} }, { path: "/src/test" }] });
	});

	it("checks a self-hosted orchestrator's folder on its machine, not this one", async () => {
		checkRepo.mockResolvedValue({ path: "/src/test", name: "test", ready: true });
		const saveRepos = vi.fn().mockResolvedValue(undefined);
		const ops = { saveRepos, savingRepos: false, host: { id: "box-b", label: "Box B" } } as unknown as BotOps;
		render(<BotOpsProvider ops={ops}><BotRepoTray bot={bot} /></BotOpsProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Repo" }));
		expect(checkRepo).toHaveBeenCalledWith("/src/test", "box-b");
		expect(saveRepos).toHaveBeenCalledWith(["/src/gritgirl", "/src/test"]);
	});

	it("says why a removal was refused, below the row", async () => {
		replace.mockRejectedValue(new Error("Setup step 1 runs in gritgirl; change or remove it in Setup before removing gritgirl"));
		render(<StandaloneBotOpsProvider bot={bot}><BotRepoTray bot={bot} /></StandaloneBotOpsProvider>);
		await userEvent.click(screen.getByRole("button", { name: /gritgirl/ }));
		expect(await screen.findByRole("alert")).toHaveTextContent("Setup step 1 runs in gritgirl");
	});

	it("shows the setup card under the tray for a folder that isn't a Git repo, adding nothing", async () => {
		checkRepo.mockResolvedValue({ path: "/src/test", name: "test", ready: false, gaps: [{ id: "not_git", options: [{ id: "create_github", recommended: true }, { id: "pick_other" }] }] });
		render(<StandaloneBotOpsProvider bot={bot}><BotRepoTray bot={bot} /></StandaloneBotOpsProvider>);
		await userEvent.click(screen.getByRole("button", { name: "Repo" }));
		const card = await screen.findByRole("group", { name: "test isn't a Git repo yet, and it isn't on GitHub." });
		expect(replace).not.toHaveBeenCalled();
		expect(screen.getByRole("button", { name: "Repo" })).toBeDisabled();
		await userEvent.click(screen.getByRole("button", { name: /Pick another repo/ }));
		expect(card).not.toBeInTheDocument();
		expect(replace).not.toHaveBeenCalled();
	});
});
