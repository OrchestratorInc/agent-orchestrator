import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";

const { state } = vi.hoisted(() => ({ state: { sessions: [] as object[] } }));
vi.mock("../../hooks/useBots", () => ({
	useBotSessions: () => ({ data: state.sessions }),
	useReplaceBotRepos: () => ({ mutateAsync: vi.fn(), isPending: false }),
	botRepoInputs: (repos: { path: string }[]) => repos.map((repo) => ({ path: repo.path })),
}));
vi.mock("./BotRepoAdder", () => ({ BotRepoAdder: ({ trigger }: { trigger: React.ReactNode }) => trigger }));
vi.mock("./BotSessionList", () => ({ BotSessionList: () => <ul aria-label="session rows" /> }));

import { BotOverviewCard } from "./BotOverviewCard";

const bot: Bot = {
	id: "b1",
	name: "Bot 1",
	color: "red",
	runtime: "local",
	homeSessionId: "home-1",
	settings: { version: 1 },
	repos: [],
	createdAt: "2026-11-01T00:00:00Z",
	updatedAt: "2026-11-01T00:00:00Z",
};

describe("BotOverviewCard", () => {
	beforeEach(() => {
		state.sessions = [];
	});

	it("asks for a repo, in the waiting colour, when the bot has none, and hides what it lacks", () => {
		render(<BotOverviewCard bot={bot} onOpen={vi.fn()} />);
		expect(screen.getByText("Add one to start")).toHaveClass("text-status-needs-you");
		expect(screen.getByRole("button", { name: "Add repo" })).toBeInTheDocument();
		expect(screen.queryByRole("region", { name: /Sessions/ })).not.toBeInTheDocument();
	});

	it("shows each repo as a chip", () => {
		render(<BotOverviewCard bot={{ ...bot, repos: [{ id: "r1", name: "web", path: "/src/web", addedAt: "2026-11-01T00:00:00Z", setup: {} }] }} onOpen={vi.fn()} />);
		expect(screen.getByRole("region", { name: "Repos" })).toHaveTextContent("web");
		expect(screen.queryByText("Add one to start")).not.toBeInTheDocument();
	});
});
