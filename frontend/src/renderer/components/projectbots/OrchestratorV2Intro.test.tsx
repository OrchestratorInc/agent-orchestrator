import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { OrchestratorV2Intro } from "./OrchestratorV2Intro";

describe("OrchestratorV2Intro", () => {
	it("says what changes, draws it, and closes on Continue", async () => {
		const onOpenChange = vi.fn();
		render(<OrchestratorV2Intro open onOpenChange={onOpenChange} />);
		expect(screen.getByRole("dialog", { name: "Orchestrator V2" })).toHaveTextContent("Worker sessions keep running.");
		expect(screen.getAllByText("Projects become orchestrators: same list, same sessions.").length).toBeGreaterThan(0);
		await userEvent.click(screen.getByRole("button", { name: "Continue" }));
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});
});
