import { describe, expect, it, vi } from "vitest";

vi.mock("react-native-reanimated", () => ({ defineAnimation: vi.fn(), Easing: { inOut: () => () => 0, quad: () => 0 } }));

import { STEADY_STEP_MS, steadyElapsed } from "./steadyTiming";

describe("steadyElapsed", () => {
	it("runs on with the frames as they land", () => {
		expect(steadyElapsed(0, 16)).toBe(16);
		expect(steadyElapsed(16, 8)).toBe(24);
	});

	it("counts a frame held up by a stall as one frame, so the motion pauses instead of jumping", () => {
		expect(steadyElapsed(16, 133)).toBe(16 + STEADY_STEP_MS);
		expect(steadyElapsed(0, 1291)).toBe(STEADY_STEP_MS);
	});

	it("never runs backwards", () => {
		expect(steadyElapsed(40, -5)).toBe(40);
	});
});
