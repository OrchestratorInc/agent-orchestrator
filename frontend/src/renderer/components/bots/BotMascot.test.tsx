import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BotMascot } from "./BotMascot";

describe("BotMascot", () => {
	it("draws the Conductor in the bot's colour by default", () => {
		const { container } = render(<BotMascot color="violet" />);
		const svg = container.querySelector("svg");
		expect(svg).toHaveAttribute("data-bot-character", "conductor");
		expect(svg).toHaveAttribute("aria-hidden", "true");
		expect(container.querySelector('[data-part="body"]')).toHaveAttribute("fill", "var(--account-color-violet)");
	});

	it("reads the character from the look token, and an override wins", () => {
		const { container, rerender } = render(<BotMascot color="teal.tuner" />);
		expect(container.querySelector("svg")).toHaveAttribute("data-bot-character", "tuner");
		expect(container.querySelector("svg")).toHaveAttribute("data-bot-color", "teal");
		expect(container.querySelector('[data-part="body"]')).toHaveAttribute("fill", "var(--account-color-teal)");
		rerender(<BotMascot color="teal.tuner" character="crash" />);
		expect(container.querySelector("svg")).toHaveAttribute("data-bot-character", "crash");
	});

	it("leaves the instrument out and takes a size and name", () => {
		const { container: withInstrument } = render(<BotMascot color="teal.pianist" />);
		const { container } = render(<BotMascot color="teal.pianist" baton={false} size="xl" label="Bot 1" />);
		expect(withInstrument.querySelectorAll('[data-part="instrument"]').length).toBeGreaterThan(0);
		expect(container.querySelectorAll('[data-part="instrument"]')).toHaveLength(0);
		expect(screen.getByRole("img", { name: "Bot 1" })).toHaveClass("size-24");
	});
});
