import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "../../hooks/useBots";

const { state } = vi.hoisted(() => ({ state: { sessions: [] as object[] } }));
vi.mock("../../hooks/useBots", () => ({ useBotSessions: () => ({ data: state.sessions }) }));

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

	it("asks for a repo, in the waiting colour, when the bot has none", () => {
		render(<BotOverviewCard bot={bot} onOpen={vi.fn()} />);
		expect(screen.getByRole("button", { name: /Repos/ })).toHaveTextContent("Add one to start");
		expect(screen.getByText("Add one to start")).toHaveClass("text-status-needs-you");
		expect(screen.queryByRole("button", { name: /Sessions/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Role/ })).not.toBeInTheDocument();
	});

	it("shows the role in place of an objective, and opens the panel at it", async () => {
		const onOpen = vi.fn();
		render(<BotOverviewCard bot={{ ...bot, objective: "Old objective", settings: { version: 1, role: "quick" } }} onOpen={onOpen} />);
		const role = screen.getByRole("button", { name: /Role/ });
		expect(role).toHaveTextContent("Quick tasks");
		expect(screen.queryByText("Old objective")).not.toBeInTheDocument();
		await userEvent.click(role);
		expect(onOpen).toHaveBeenCalledWith("role");
	});

	it("never shows Specialist: a bot saved with it reads as its job's words", () => {
		render(<BotOverviewCard bot={{ ...bot, settings: { version: 1, role: "specialist" as "custom", roleDetail: "Review pull requests" } }} onOpen={vi.fn()} />);
		const role = screen.getByRole("button", { name: /Role/ });
		expect(role).toHaveTextContent("Review pull requests");
		expect(role).not.toHaveTextContent("Specialist");
	});

	it("names a role of the user's own by their words", () => {
		render(<BotOverviewCard bot={{ ...bot, settings: { version: 1, role: "custom", roleDetail: "Release captain" } }} onOpen={vi.fn()} />);
		expect(screen.getByRole("button", { name: /Role/ })).toHaveTextContent("Release captain");
	});

	it("opens the details at the line that was clicked", async () => {
		const onOpen = vi.fn();
		render(<BotOverviewCard bot={{ ...bot, repos: [{ id: "r1", name: "web", path: "/src/web", addedAt: "2026-11-01T00:00:00Z", setup: {} }] }} onOpen={onOpen} />);
		await userEvent.click(screen.getByRole("button", { name: /Repos/ }));
		expect(onOpen).toHaveBeenCalledWith("repos");
	});
});
