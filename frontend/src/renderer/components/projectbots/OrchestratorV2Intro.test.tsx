import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { OrchestratorV2Intro } from "./OrchestratorV2Intro";

describe("OrchestratorV2Intro", () => {
	it("shows each bot's example and closes on Got it", async () => {
		const onOpenChange = vi.fn();
		render(<OrchestratorV2Intro open onOpenChange={onOpenChange} />);
		const dialog = screen.getByRole("dialog", { name: "Orchestrators are now bots" });
		expect(screen.getByRole("img", { name: /Every bot drops in/ })).toBeInTheDocument();
		for (const line of ["Both PRs are ready", "Next review at 6:00 pm", "Watching #231", "Testing #240"]) {
			expect(dialog).toHaveTextContent(line);
		}
		// Not now needs somewhere to go.
		expect(screen.queryByRole("button", { name: "Not now" })).not.toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Got it" }));
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("opens on Got it, so Enter keeps V2", () => {
		render(<OrchestratorV2Intro open onOpenChange={vi.fn()} onContinue={vi.fn()} onNotNow={vi.fn()} />);
		expect(screen.getByRole("button", { name: "Got it" })).toHaveFocus();
	});

	it("Got it continues and Not now goes back", async () => {
		const onContinue = vi.fn();
		const onNotNow = vi.fn();
		render(<OrchestratorV2Intro open onOpenChange={vi.fn()} onContinue={onContinue} onNotNow={onNotNow} />);
		await userEvent.click(screen.getByRole("button", { name: "Not now" }));
		expect(onNotNow).toHaveBeenCalledTimes(1);
		await userEvent.click(screen.getByRole("button", { name: "Got it" }));
		expect(onContinue).toHaveBeenCalledTimes(1);
	});
});
