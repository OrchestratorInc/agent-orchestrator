import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, leave } = vi.hoisted(() => ({
	state: { mode: "v1", save: vi.fn(), update: vi.fn() },
	leave: vi.fn(),
}));

vi.mock("../../hooks/useOrchestratorMode", () => ({
	useOrchestratorModeSupported: () => true,
	useOrchestratorMode: () => state.mode,
	useUpdateOrchestratorMode: () => ({ update: state.update, save: state.save, saving: false, error: undefined }),
}));
vi.mock("../projectbots/ProjectBotsSidebar", () => ({ useLeaveSettingsForOrchestrator: () => leave }));

import { OrchestratorModeRow } from "./OrchestratorModeRow";

describe("OrchestratorModeRow", () => {
	beforeEach(() => vi.clearAllMocks());

	it("turning V2 on shows the intro; Got it leaves Settings once V2 is saved", async () => {
		state.save.mockResolvedValue(true);
		render(<OrchestratorModeRow />);
		await userEvent.click(screen.getByRole("switch", { name: "Orchestrator V2" }));
		expect(state.save).toHaveBeenCalledWith("v2");
		await userEvent.click(screen.getByRole("button", { name: "Got it" }));
		expect(leave).toHaveBeenCalledTimes(1);
	});

	it("stays in Settings when V2 did not save", async () => {
		state.save.mockResolvedValue(false);
		render(<OrchestratorModeRow />);
		await userEvent.click(screen.getByRole("switch", { name: "Orchestrator V2" }));
		await userEvent.click(screen.getByRole("button", { name: "Got it" }));
		expect(leave).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});

	it("Not now turns V2 back off once its save settles, and stays in Settings", async () => {
		state.save.mockResolvedValue(true);
		render(<OrchestratorModeRow />);
		await userEvent.click(screen.getByRole("switch", { name: "Orchestrator V2" }));
		await userEvent.click(screen.getByRole("button", { name: "Not now" }));
		expect(state.update).toHaveBeenCalledWith("v1");
		expect(leave).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
	});
});
