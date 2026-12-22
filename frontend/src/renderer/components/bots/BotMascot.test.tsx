import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BOT_CHARACTERS } from "../../lib/bot-palette";
import { BotMascot } from "./BotMascot";

describe("BotMascot", () => {
	it("draws the Orchestrator in the bot's colour, lifted for its body, by default", () => {
		const { container } = render(<BotMascot color="violet" />);
		const svg = container.querySelector("svg");
		expect(svg).toHaveAttribute("data-bot-character", "conductor");
		expect(svg).toHaveAttribute("aria-hidden", "true");
		expect(container.querySelector('[data-part="body"]')).toHaveAttribute("fill", "oklch(from var(--account-color-violet) calc(l + 0.05) c h)");
	});

	it("reads the character from the look token, and an override wins", () => {
		const { container, rerender } = render(<BotMascot color="teal.tuner" />);
		expect(container.querySelector("svg")).toHaveAttribute("data-bot-character", "tuner");
		expect(container.querySelector("svg")).toHaveAttribute("data-bot-color", "teal");
		expect(container.querySelector('[data-part="body"]')).toHaveAttribute("fill", "oklch(from var(--account-color-teal) calc(l + 0.11) c h)");
		rerender(<BotMascot color="teal.tuner" character="crash" />);
		expect(container.querySelector("svg")).toHaveAttribute("data-bot-character", "crash");
	});

	it("gives every character its own outline, kept when the tool is left out", () => {
		const outline = (color: string, baton = true) => render(<BotMascot color={color} baton={baton} />).container.querySelector('[data-figure="side"]')?.getAttribute("d");
		const outlines = BOT_CHARACTERS.map((character) => outline(`blue.${character}`));
		expect(new Set(outlines).size).toBe(BOT_CHARACTERS.length);
		expect(outline("blue.pianist", false)).toBe(outline("blue.pianist"));
	});

	it("leaves the tool out and takes a size and name", () => {
		const { container: withInstrument } = render(<BotMascot color="teal.pianist" />);
		const { container } = render(<BotMascot color="teal.pianist" baton={false} size="xl" label="Bot 1" />);
		expect(withInstrument.querySelectorAll('[data-part="instrument"]').length).toBeGreaterThan(0);
		expect(container.querySelectorAll('[data-part="instrument"]')).toHaveLength(0);
		expect(screen.getByRole("img", { name: "Bot 1" })).toHaveClass("size-24");
	});
});
