import { describe, expect, it, vi } from "vitest";

vi.mock("react-native-reanimated", () => ({ defineAnimation: vi.fn(), Easing: { inOut: () => () => 0, quad: () => 0 } }));

import { STEADY_STEP_MS, steadyElapsed } from "./steadyTiming";

describe("steadyElapsed", () => {
	it("runs on with the frames as they land", () => {
		expect(steadyElapsed(0, 16, 0)).toBe(16);
		expect(steadyElapsed(16, 8, 8)).toBe(24);
	});

	it("counts a stall after steady frames as one frame, so the motion pauses instead of jumping", () => {
		expect(steadyElapsed(16, 133, 16)).toBe(16 + STEADY_STEP_MS);
		expect(steadyElapsed(0, 1291, 0)).toBe(STEADY_STEP_MS);
	});

	it("keeps real time on a device whose every frame is slow", () => {
		expect(steadyElapsed(33, 33, 33)).toBe(66);
		expect(steadyElapsed(100, 50, 50)).toBe(150);
	});

	it("never runs backwards", () => {
		expect(steadyElapsed(40, -5, 16)).toBe(40);
	});
});
