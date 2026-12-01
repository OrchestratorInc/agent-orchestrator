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

	it("leaves out lines with nothing in them", () => {
		render(<BotOverviewCard bot={{ ...bot, objective: "Keep CI green" }} onOpen={vi.fn()} />);
		expect(screen.getByRole("button", { name: /Objective/ })).toHaveTextContent("Keep CI green");
		expect(screen.queryByRole("button", { name: /Sessions/ })).not.toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Repos/ })).not.toBeInTheDocument();
	});

	it("shows nothing at all when the bot has no sessions, repos or objective", () => {
		const { container } = render(<BotOverviewCard bot={bot} onOpen={vi.fn()} />);
		expect(container).toBeEmptyDOMElement();
	});

	it("opens the details at the line that was clicked", async () => {
		const onOpen = vi.fn();
		render(<BotOverviewCard bot={{ ...bot, repos: [{ id: "r1", name: "web", path: "/src/web", addedAt: "2026-11-01T00:00:00Z", setup: {} }] }} onOpen={onOpen} />);
		await userEvent.click(screen.getByRole("button", { name: /Repos/ }));
		expect(onOpen).toHaveBeenCalledWith("repos");
	});
});
