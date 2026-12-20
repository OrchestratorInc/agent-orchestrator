import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rest } from "../../lib/bot-poses";
import { BotMascot } from "./BotMascot";
import { type Frame, loopPosition, WorkingMascot } from "./useMascotPose";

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

	it("mounts mid-loop where it would be, not from the start, so a switch, reload or second pane does not replay it", () => {
		const running = render(working());
		const resting = render(<BotMascot color="violet.drummer" />);
		// Well into the loop: playing its instrument, not at rest.
		act(() => void vi.advanceTimersByTime(2010));
		const mountedNow = render(working());
		expect(mountedNow.container.innerHTML).toBe(running.container.innerHTML);
		expect(mountedNow.container.innerHTML).not.toBe(resting.container.innerHTML);
	});
});
