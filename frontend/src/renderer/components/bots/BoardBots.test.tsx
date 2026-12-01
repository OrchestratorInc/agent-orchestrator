import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, useBotsCalls } = vi.hoisted(() => ({
	state: { enabled: true, bots: [] as { id: string; name: string; color: string }[] },
	useBotsCalls: [] as unknown[],
}));

vi.mock("../../hooks/useBotsExperience", () => ({ useBotsExperience: (enabled = true) => enabled && state.enabled }));
vi.mock("../../hooks/useBots", () => ({
	useBots: (enabled: boolean) => {
		useBotsCalls.push(enabled);
		return { data: enabled ? state.bots : undefined };
	},
}));

import { useBoardBots } from "./BoardBots";

type Card = { id: string; botId?: string };

function Board({ sessions, scope = "all", local = true }: { sessions: Card[]; scope?: string; local?: boolean }) {
	const bots = useBoardBots(sessions, scope, local);
	return (
		<div>
			{bots.chips}
			<ul>
				{bots.filter(sessions).map((session) => (
					<li key={session.id} data-testid="card">
						{bots.faceFor(session)}
						{session.id}
					</li>
				))}
			</ul>
		</div>
	);
}

const cards: Card[] = [{ id: "w1", botId: "b1" }, { id: "w2", botId: "b2" }, { id: "w3", botId: "b1" }, { id: "plain" }];
const cardIds = () => screen.getAllByTestId("card").map((card) => card.textContent);

describe("useBoardBots", () => {
	beforeEach(() => {
		state.enabled = true;
		state.bots = [
			{ id: "b1", name: "Login bot", color: "teal" },
			{ id: "b2", name: "Docs bot", color: "pink" },
			{ id: "b3", name: "Idle bot", color: "blue" },
		];
		useBotsCalls.length = 0;
	});

	it("shows a chip per bot with cards here, with its count", () => {
		render(<Board sessions={cards} />);
		expect(screen.getByRole("button", { name: "Login bot (2)" })).toHaveAttribute("aria-pressed", "false");
		expect(screen.getByRole("button", { name: "Docs bot (1)" })).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Idle bot/ })).not.toBeInTheDocument();
	});

	it("filters the cards by botId and clears on a second press", async () => {
		render(<Board sessions={cards} />);
		await userEvent.click(screen.getByRole("button", { name: "Login bot (2)" }));
		expect(cardIds()).toEqual(["Login botw1", "Login botw3"]);
		expect(screen.getByRole("button", { name: "Login bot (2)" })).toHaveAttribute("aria-pressed", "true");
		await userEvent.click(screen.getByRole("button", { name: "Login bot (2)" }));
		expect(cardIds()).toHaveLength(4);
	});

	it("puts the bot's face on its cards only", () => {
		render(<Board sessions={cards} />);
		expect(cardIds()).toEqual(["Login botw1", "Docs botw2", "Login botw3", "plain"]);
		expect(screen.getAllByTitle("Started by Login bot")).toHaveLength(2);
	});

	it("resets the filter when the board's scope changes", async () => {
		const { rerender } = render(<Board sessions={cards} scope="a" />);
		await userEvent.click(screen.getByRole("button", { name: "Docs bot (1)" }));
		expect(cardIds()).toHaveLength(1);
		rerender(<Board sessions={cards} scope="b" />);
		expect(cardIds()).toHaveLength(4);
	});

	it("drops a selection whose bot was deleted", async () => {
		const { rerender } = render(<Board sessions={cards} />);
		await userEvent.click(screen.getByRole("button", { name: "Docs bot (1)" }));
		state.bots = state.bots.filter((bot) => bot.id !== "b2");
		rerender(<Board sessions={[...cards]} />);
		expect(cardIds()).toHaveLength(4);
	});

	it("ignores botId while Bots Experience is off", () => {
		state.enabled = false;
		render(<Board sessions={cards} />);
		expect(screen.queryByRole("group")).not.toBeInTheDocument();
		expect(cardIds()).toEqual(["w1", "w2", "w3", "plain"]);
		expect(useBotsCalls.every((enabled) => enabled === false)).toBe(true);
	});

	it("leaves a remote host's board alone", () => {
		render(<Board sessions={cards} local={false} />);
		expect(screen.queryByRole("group")).not.toBeInTheDocument();
		expect(cardIds()).toEqual(["w1", "w2", "w3", "plain"]);
	});
});
