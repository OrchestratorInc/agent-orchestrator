import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COACHMARK_ACTIVE_MS, resetAgentSwitchCoachmarkForTest, useAgentSwitchCoachmarkStore } from "../../lib/agent-switch-coachmark";
import { AgentSwitchCoachmark } from "./AgentSwitchCoachmark";

vi.mock("../../lib/nudges/telemetry", () => ({ reportNudgeShown: vi.fn(), reportNudgeClicked: vi.fn(), reportNudgeDismissed: vi.fn() }));

function Composer({ busy = false }: { busy?: boolean }) {
	return (
		<div>
			<button type="button" data-telemetry-id="composer.model_picker" data-state="closed">Claude Code</button>
			<AgentSwitchCoachmark sessionId="s1" busy={busy} />
		</div>
	);
}

const tick = () => act(() => useAgentSwitchCoachmarkStore.setState((state) => ({ tick: state.tick + 1 })));
const coachmark = () => screen.queryByTestId("agent-switch-coachmark");

describe("AgentSwitchCoachmark", () => {
	beforeEach(() => {
		window.localStorage.clear();
		window.localStorage.setItem("ao.activeTime.v1", String(COACHMARK_ACTIVE_MS));
		resetAgentSwitchCoachmarkForTest();
		// jsdom lays nothing out; the selector is on screen.
		vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([{}] as unknown as DOMRectList);
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
	});
	afterEach(() => vi.restoreAllMocks());

	it("points at the selector once eligible, and closing ends it for good", async () => {
		const { unmount } = render(<Composer />);
		await waitFor(() => expect(coachmark()).not.toBeNull());
		expect(coachmark()?.textContent).toContain("two clicks");
		fireEvent.click(screen.getByLabelText("Close"));
		await waitFor(() => expect(coachmark()).toBeNull());
		unmount();
		resetAgentSwitchCoachmarkForTest();
		render(<Composer />);
		await tick();
		expect(coachmark()).toBeNull();
	});

	it("waits while the agent works", async () => {
		const { rerender } = render(<Composer busy />);
		await tick();
		expect(coachmark()).toBeNull();
		rerender(<Composer />);
		await waitFor(() => expect(coachmark()).not.toBeNull());
	});

	it("waits while another dialog is open", async () => {
		const dialog = document.createElement("div");
		dialog.setAttribute("role", "dialog");
		dialog.setAttribute("data-state", "open");
		document.body.append(dialog);
		render(<Composer />);
		await tick();
		expect(coachmark()).toBeNull();
		dialog.remove();
		await tick();
		await waitFor(() => expect(coachmark()).not.toBeNull());
	});

	it("hides at once when a menu opens over it, and comes back when it closes", async () => {
		render(<Composer />);
		await waitFor(() => expect(coachmark()).not.toBeNull());
		const menu = document.createElement("div");
		menu.setAttribute("role", "menu");
		menu.setAttribute("data-state", "open");
		document.body.append(menu);
		// No active-time tick: the page change alone hides it.
		await waitFor(() => expect(coachmark()).toBeNull());
		menu.remove();
		await waitFor(() => expect(coachmark()).not.toBeNull());
		expect(useAgentSwitchCoachmarkStore.getState().done).toBe("shown");
	});

	it("is never claimed by a window that is not focused", async () => {
		vi.mocked(document.hasFocus).mockReturnValue(false);
		render(<Composer />);
		await tick();
		expect(coachmark()).toBeNull();
		expect(useAgentSwitchCoachmarkStore.getState().done).toBeUndefined();
	});

	it("opening the selector dismisses it", async () => {
		render(<Composer />);
		await waitFor(() => expect(coachmark()).not.toBeNull());
		act(() => screen.getByText("Claude Code").setAttribute("data-state", "open"));
		await waitFor(() => expect(coachmark()).toBeNull());
		expect(useAgentSwitchCoachmarkStore.getState().done).toBe("dismissed");
	});

	it("opening the selector while the coachmark is hidden still ends it", async () => {
		const { rerender } = render(<Composer />);
		await waitFor(() => expect(coachmark()).not.toBeNull());
		rerender(<Composer busy />);
		await waitFor(() => expect(coachmark()).toBeNull());
		act(() => screen.getByText("Claude Code").setAttribute("data-state", "open"));
		await waitFor(() => expect(useAgentSwitchCoachmarkStore.getState().done).toBe("dismissed"));
		rerender(<Composer />);
		await tick();
		expect(coachmark()).toBeNull();
	});

	it("goes away for good after 5 seconds on screen, not counting time hovered", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			render(<Composer />);
			await waitFor(() => expect(coachmark()).not.toBeNull());
			fireEvent.pointerEnter(coachmark()!);
			act(() => vi.advanceTimersByTime(8_000));
			expect(coachmark()).not.toBeNull();
			fireEvent.pointerLeave(coachmark()!);
			act(() => vi.advanceTimersByTime(4_000));
			expect(coachmark()).not.toBeNull();
			act(() => vi.advanceTimersByTime(1_500));
			await waitFor(() => expect(coachmark()).toBeNull());
			expect(useAgentSwitchCoachmarkStore.getState().done).toBe("dismissed");
		} finally {
			vi.useRealTimers();
		}
	});

	it("stays paused while focused even after the pointer leaves", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			render(<Composer />);
			await waitFor(() => expect(coachmark()).not.toBeNull());
			fireEvent.focus(screen.getByText("Show me"));
			fireEvent.pointerEnter(coachmark()!);
			fireEvent.pointerLeave(coachmark()!);
			act(() => vi.advanceTimersByTime(8_000));
			expect(coachmark()).not.toBeNull();
			fireEvent.blur(screen.getByText("Show me"));
			act(() => vi.advanceTimersByTime(5_500));
			await waitFor(() => expect(coachmark()).toBeNull());
		} finally {
			vi.useRealTimers();
		}
	});

	it("a hover held when the tip hid does not keep it up once it shows again", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const { rerender } = render(<Composer />);
			await waitFor(() => expect(coachmark()).not.toBeNull());
			fireEvent.pointerEnter(coachmark()!);
			rerender(<Composer busy />);
			await waitFor(() => expect(coachmark()).toBeNull());
			rerender(<Composer />);
			await waitFor(() => expect(coachmark()).not.toBeNull());
			act(() => vi.advanceTimersByTime(5_500));
			await waitFor(() => expect(coachmark()).toBeNull());
			expect(useAgentSwitchCoachmarkStore.getState().done).toBe("dismissed");
		} finally {
			vi.useRealTimers();
		}
	});

	it("Show me ends the tip and plays the demo over the selector until Escape", async () => {
		render(<Composer />);
		await waitFor(() => expect(coachmark()).not.toBeNull());
		fireEvent.click(screen.getByText("Show me"));
		await waitFor(() => expect(coachmark()).toBeNull());
		expect(useAgentSwitchCoachmarkStore.getState().done).toBe("dismissed");
		expect(screen.getByTestId("agent-switch-demo")).not.toBeNull();
		fireEvent.keyDown(window, { key: "Escape" });
		await waitFor(() => expect(screen.queryByTestId("agent-switch-demo")).toBeNull());
	});

	it("the demo ends on its own", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			render(<Composer />);
			await waitFor(() => expect(coachmark()).not.toBeNull());
			fireEvent.click(screen.getByText("Show me"));
			expect(screen.getByTestId("agent-switch-demo")).not.toBeNull();
			act(() => vi.advanceTimersByTime(9_000));
			await waitFor(() => expect(screen.queryByTestId("agent-switch-demo")).toBeNull());
		} finally {
			vi.useRealTimers();
		}
	});

	it("the demo's close button also closes the selector menu it opened", async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			render(<Composer />);
			await waitFor(() => expect(coachmark()).not.toBeNull());
			// A stand-in for the real menu: opens on pointerdown, closes on Escape.
			const trigger = screen.getByText("Claude Code");
			trigger.addEventListener("pointerdown", () => {
				trigger.setAttribute("data-state", "open");
				const menu = document.createElement("div");
				menu.setAttribute("role", "menu");
				menu.addEventListener("keydown", (event) => {
					if (event.key !== "Escape") return;
					trigger.setAttribute("data-state", "closed");
					menu.remove();
				});
				document.body.append(menu);
			});
			fireEvent.click(screen.getByText("Show me"));
			await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
			expect(trigger.getAttribute("data-state")).toBe("open");
			const demo = screen.getByTestId("agent-switch-demo");
			fireEvent.click(within(demo).getByLabelText("Close"));
			expect(trigger.getAttribute("data-state")).toBe("closed");
			act(() => vi.advanceTimersByTime(500));
			await waitFor(() => expect(screen.queryByTestId("agent-switch-demo")).toBeNull());
		} finally {
			vi.useRealTimers();
		}
	});

	it("never shows to an install that has switched", async () => {
		window.localStorage.setItem("ao.agentSwitch.used.v1", "1");
		resetAgentSwitchCoachmarkForTest();
		render(<Composer />);
		await tick();
		expect(coachmark()).toBeNull();
	});
});
