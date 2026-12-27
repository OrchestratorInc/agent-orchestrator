import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { state, leave, capture } = vi.hoisted(() => ({
	state: { mode: "v1", save: vi.fn(), switchMine: vi.fn() },
	leave: vi.fn(),
	capture: vi.fn(),
}));

vi.mock("../../hooks/useOrchestratorMode", () => ({
	useOrchestratorModeSupported: () => true,
	useOrchestratorMode: () => state.mode,
	useUpdateOrchestratorMode: () => ({ save: state.save, saving: false, error: undefined }),
}));
vi.mock("../../hooks/useCloudOrchestratorMode", () => ({ useSwitchMyCloudProjects: () => state.switchMine }));
vi.mock("../../lib/telemetry", () => ({ captureRendererEvent: capture }));
vi.mock("../projectbots/ProjectBotsSidebar", () => ({ useLeaveSettingsForOrchestrator: () => leave }));

import { OrchestratorModeRow } from "./OrchestratorModeRow";

describe("OrchestratorModeRow", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.mode = "v1";
	});

	it("turning V2 on shows the intro; Got it leaves Settings once V2 is saved", async () => {
		state.save.mockResolvedValue(true);
		render(<OrchestratorModeRow />);
		await userEvent.click(screen.getByRole("switch", { name: "Orchestrator V2" }));
		expect(state.save).toHaveBeenCalledWith("v2");
		// Shared Cloud projects wait for the answer: flipping the switch alone moves nobody.
		expect(state.switchMine).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole("button", { name: "Got it" }));
		expect(leave).toHaveBeenCalledTimes(1);
		// The person's own Cloud projects follow, once this app's mode is saved.
		expect(state.switchMine).toHaveBeenCalledWith("v2");
		expect(capture).toHaveBeenCalledWith("ao.orchestrators.mode_changed", { from: "v1", to: "v2", source: "intro_got_it" });
	});

	it("turning V2 off reports the switch back to V1", async () => {
		state.mode = "v2";
		state.save.mockResolvedValue(true);
		render(<OrchestratorModeRow />);
		await userEvent.click(screen.getByRole("switch", { name: "Orchestrator V2" }));
		await waitFor(() => expect(capture).toHaveBeenCalledWith("ao.orchestrators.mode_changed", { from: "v2", to: "v1", source: "settings" }));
	});

	it("stays in Settings when V2 did not save", async () => {
		state.save.mockResolvedValue(false);
		render(<OrchestratorModeRow />);
		await userEvent.click(screen.getByRole("switch", { name: "Orchestrator V2" }));
		await userEvent.click(screen.getByRole("button", { name: "Got it" }));
		expect(leave).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(capture).not.toHaveBeenCalled();
	});

	it("Not now turns V2 back off once its save settles, and stays in Settings", async () => {
		let settle: (saved: boolean) => void = () => {};
		state.save.mockReturnValue(new Promise<boolean>((resolve) => { settle = resolve; }));
		render(<OrchestratorModeRow />);
		const toggle = screen.getByRole("switch", { name: "Orchestrator V2" });
		await userEvent.click(toggle);
		await userEvent.click(screen.getByRole("button", { name: "Not now" }));
		// Saving V1 before V2 lands would let V2 win.
		expect(state.save).not.toHaveBeenCalledWith("v1");
		settle(true);
		await waitFor(() => expect(state.save).toHaveBeenCalledWith("v1"));
		expect(leave).not.toHaveBeenCalled();
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		await waitFor(() => expect(toggle).toHaveFocus());
		// The person's Cloud projects, which everyone in them sees, never moved.
		expect(state.switchMine).not.toHaveBeenCalled();
		await waitFor(() => expect(capture).toHaveBeenCalledWith("ao.orchestrators.mode_changed", { from: "v1", to: "v1", source: "intro_not_now" }));
		expect(capture).toHaveBeenCalledTimes(1);
	});

	it("Not now saves nothing when V2 did not save", async () => {
		state.save.mockResolvedValue(false);
		render(<OrchestratorModeRow />);
		await userEvent.click(screen.getByRole("switch", { name: "Orchestrator V2" }));
		await userEvent.click(screen.getByRole("button", { name: "Not now" }));
		await act(async () => {});
		expect(state.save).not.toHaveBeenCalledWith("v1");
	});

	it("Escape only closes the intro: V2 stays on and Settings stays open", async () => {
		state.save.mockResolvedValue(true);
		render(<OrchestratorModeRow />);
		const toggle = screen.getByRole("switch", { name: "Orchestrator V2" });
		await userEvent.click(toggle);
		await userEvent.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
		expect(state.save).not.toHaveBeenCalledWith("v1");
		expect(leave).not.toHaveBeenCalled();
		await waitFor(() => expect(toggle).toHaveFocus());
		// Closing keeps V2, so their Cloud projects follow.
		await waitFor(() => expect(state.switchMine).toHaveBeenCalledWith("v2"));
		expect(capture).toHaveBeenCalledWith("ao.orchestrators.mode_changed", { from: "v1", to: "v2", source: "intro_dismissed" });
	});
});
