import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BotView } from "./bot-ops";

const { saveRepos, ops } = vi.hoisted(() => ({
	saveRepos: vi.fn(),
	ops: { current: {} as Record<string, unknown> },
}));

vi.mock("./bot-ops", async (importOriginal) => ({
	...(await importOriginal<typeof import("./bot-ops")>()),
	useBotOps: () => ops.current,
}));
vi.mock("./BotRepoAdder", () => ({ BotRepoAdder: () => null, useBotRepoAdd: () => ({ add: vi.fn(), element: null, settingUp: false }) }));
vi.mock("./CloudRepoSources", () => ({ CloudRepoAddRow: () => <p>add row</p> }));

import { TooltipProvider } from "../ui/tooltip";
import { BotPanel, BotReposSection } from "./BotPanel";

const bot = {
	id: "b1",
	name: "Nova",
	color: "red",
	objective: "",
	repos: [{ id: "r1", name: "api", path: "https://github.com/acme/api" }],
} as unknown as BotView;

describe("a cloud orchestrator's repos in the panel", () => {
	beforeEach(() => {
		saveRepos.mockReset();
		ops.current = { repoKind: "github", cloudOrgId: "org-1", saveRepos, savingRepos: false, reposError: undefined };
	});

	it("leaves a failed add to the card or picker that made it, so the error shows once and goes with the card", () => {
		ops.current = { ...ops.current, reposError: new Error("Orchestrator can't see acme/notes on GitHub.") };
		render(<TooltipProvider><BotReposSection bot={bot} /></TooltipProvider>);
		expect(screen.queryByRole("alert")).not.toBeInTheDocument();
	});

	it("still says when removing a repo fails", async () => {
		saveRepos.mockRejectedValue(new Error("Couldn't remove api."));
		render(<TooltipProvider><BotReposSection bot={bot} /></TooltipProvider>);
		await userEvent.click(screen.getByRole("button", { name: /api/ }));
		await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Couldn't remove api."));
	});
});

describe("someone else's orchestrator in the panel", () => {
	it("shows its name and look with nothing to change", () => {
		ops.current = { readOnly: true, repoKind: "github", cloudOrgId: "org-1", saveRepos, savingRepos: false, updating: false, sessions: { data: [], isLoading: false, failed: false } };
		render(<TooltipProvider><BotPanel bot={bot} /></TooltipProvider>);
		expect(screen.getByRole("textbox")).toBeDisabled();
		for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled();
		expect(screen.queryByText("add row")).not.toBeInTheDocument();
	});
});
