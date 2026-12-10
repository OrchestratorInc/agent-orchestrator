import { act, render, screen, waitFor } from "@testing-library/react";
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
		let settle: (saved: boolean) => void = () => {};
		state.save.mockReturnValue(new Promise<boolean>((resolve) => { settle = resolve; }));
		render(<OrchestratorModeRow />);
		const toggle = screen.getByRole("switch", { name: "Orchestrator V2" });
		await userEvent.click(toggle);
		await userEvent.click(screen.getByRole("button", { name: "Not now" }));
		// Saving V1 before V2 lands would let V2 win.
		expect(state.update).not.toHaveBeenCalled();
		settle(true);
		await waitFor(() => expect(state.update).toHaveBeenCalledWith("v1"));
		expect(leave).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		await waitFor(() => expect(toggle).toHaveFocus());
	});

	it("Not now saves nothing when V2 did not save", async () => {
		state.save.mockResolvedValue(false);
		render(<OrchestratorModeRow />);
		await userEvent.click(screen.getByRole("switch", { name: "Orchestrator V2" }));
		await userEvent.click(screen.getByRole("button", { name: "Not now" }));
		await act(async () => {});
		expect(state.update).not.toHaveBeenCalled();
	});

	it("Escape only closes the intro: V2 stays on and Settings stays open", async () => {
		state.save.mockResolvedValue(true);
		render(<OrchestratorModeRow />);
		const toggle = screen.getByRole("switch", { name: "Orchestrator V2" });
		await userEvent.click(toggle);
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(state.update).not.toHaveBeenCalled();
		expect(leave).not.toHaveBeenCalled();
		await waitFor(() => expect(toggle).toHaveFocus());
	});
});
