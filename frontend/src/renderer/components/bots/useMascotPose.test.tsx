import { render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rest } from "../../lib/bot-figure";
import { BotMascot } from "./BotMascot";
import { type Frame, loopPosition } from "../../../../../packages/shared/orchestrator/bot-idle";
import { WorkingMascot } from "./useMascotPose";

describe("loopPosition", () => {
	const frames: Frame[] = [[100, rest], [50, { eyes: "blink" }], [200, rest]];

	it("finds the frame the wall clock is in and how long it has left", () => {
		expect(loopPosition(frames, 0)).toEqual({ index: 0, left: 100 });
		expect(loopPosition(frames, 120)).toEqual({ index: 1, left: 30 });
		expect(loopPosition(frames, 349)).toEqual({ index: 2, left: 1 });
		// The loop wraps: 350 ms is its start again.
		expect(loopPosition(frames, 350 * 7 + 160)).toEqual({ index: 2, left: 190 });
	});
});

describe("a working mascot", () => {
	const originalMatchMedia = window.matchMedia;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as typeof window.matchMedia;
	});
	afterEach(() => {
		vi.useRealTimers();
		window.matchMedia = originalMatchMedia;
	});

	const working = () => (
		<WorkingMascot.Provider value="working">
			<BotMascot color="violet.drummer" />
		</WorkingMascot.Provider>
	);

	it("draws a thinking face where the wall clock says, so a switch, reload or second pane carries on instead of starting over", () => {
		vi.setSystemTime(2010);
		const first = render(working()).container.innerHTML;
		// Mounted again at the same moment: the same face, not the start of a loop.
		const again = render(working()).container.innerHTML;
		vi.setSystemTime(5400);
		const later = render(working()).container.innerHTML;
		const resting = render(<BotMascot color="violet.drummer" />).container.innerHTML;
		expect(again).toBe(first);
		expect(later).not.toBe(first);
		expect(first).not.toBe(resting);
	});
});
