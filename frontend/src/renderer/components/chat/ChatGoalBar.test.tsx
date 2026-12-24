import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ConversationGoal, useConversationGoal } from "../../hooks/useConversationGoal";
import { ChatGoalBar, formatGoalTime, formatGoalTokens } from "./ChatGoalBar";

type Goal = ReturnType<typeof useConversationGoal>;

function fakeGoal(goal: ConversationGoal | undefined, supported = true) {
	const setStatus = vi.fn();
	const clear = vi.fn();
	const value = {
		supported,
		goal,
		start: { mutate: vi.fn(), mutateAsync: vi.fn() },
		setStatus: { mutate: setStatus, mutateAsync: vi.fn() },
		clear: { mutate: clear, mutateAsync: vi.fn() },
		pending: false,
		error: null,
		reset: vi.fn(),
	} as unknown as Goal;
	return { value, setStatus, clear };
}

const working: ConversationGoal = {
	objective: "Ship the release notes",
	status: "active",
	tokenBudget: 50_000,
	tokensUsed: 12_400,
	timeUsedSeconds: 125,
};

describe("ChatGoalBar", () => {
	it("shows the objective, its usage and a pause control while the agent works", () => {
		const { value, setStatus } = fakeGoal(working);
		render(<ChatGoalBar goal={value} />);

		expect(screen.getByText("Ship the release notes")).toBeTruthy();
		expect(screen.getByText(/Working · 12k of 50k tokens · 2m/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Pause" }));
		expect(setStatus).toHaveBeenCalledWith("paused");
	});

	it("offers to resume a paused goal and to clear it", () => {
		const { value, setStatus, clear } = fakeGoal({ ...working, status: "paused", tokenBudget: undefined });
		render(<ChatGoalBar goal={value} />);

		expect(screen.getByText(/Paused · 12k tokens/)).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Resume" }));
		expect(setStatus).toHaveBeenCalledWith("active");
		fireEvent.click(screen.getByRole("button", { name: "Clear" }));
		expect(clear).toHaveBeenCalled();
	});

	it("lets a finished goal be dismissed but not resumed", () => {
		const { value } = fakeGoal({ ...working, status: "complete" });
		render(<ChatGoalBar goal={value} />);

		expect(screen.queryByRole("button", { name: "Pause" })).toBeNull();
		expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
		expect(screen.getByRole("button", { name: "Dismiss" })).toBeTruthy();
	});

	it("draws nothing without a goal or for an agent without goals", () => {
		const { container: none } = render(<ChatGoalBar goal={fakeGoal(undefined).value} />);
		expect(none.innerHTML).toBe("");
		const { container: unsupported } = render(<ChatGoalBar goal={fakeGoal(working, false).value} />);
		expect(unsupported.innerHTML).toBe("");
	});
});

describe("goal usage formatting", () => {
	it("keeps token counts short", () => {
		expect(formatGoalTokens(950)).toBe("950");
		expect(formatGoalTokens(1_000)).toBe("1k");
		expect(formatGoalTokens(1_250)).toBe("1.3k");
		expect(formatGoalTokens(12_400)).toBe("12k");
		expect(formatGoalTokens(1_500_000)).toBe("1.5M");
	});

	it("reads time in the largest useful units", () => {
		expect(formatGoalTime(45)).toBe("45s");
		expect(formatGoalTime(125)).toBe("2m");
		expect(formatGoalTime(3_600)).toBe("1h");
		expect(formatGoalTime(7_500)).toBe("2h 5m");
	});
});
