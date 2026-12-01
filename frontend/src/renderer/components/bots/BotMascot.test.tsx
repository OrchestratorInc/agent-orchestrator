import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { BotMascot } from "./BotMascot";

describe("BotMascot", () => {
	it("draws Ruto in the bot's colour with the baton", () => {
		const { container } = render(<BotMascot color="violet" />);
		expect(container.querySelector('[data-part="body"]')).toHaveAttribute("fill", "var(--account-color-violet)");
		expect(container.querySelector('[data-part="baton"]')).not.toBeNull();
		expect(container.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
	});

	it("leaves the baton out and takes a size and name", () => {
		const { container } = render(<BotMascot color="teal" baton={false} size="xl" label="Bot 1" />);
		expect(container.querySelector('[data-part="baton"]')).toBeNull();
		expect(screen.getByRole("img", { name: "Bot 1" })).toHaveClass("size-24");
	});
});
