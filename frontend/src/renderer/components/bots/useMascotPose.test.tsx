import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rest } from "../../lib/bot-figure";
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
		// The shared frame loop ends on its next frame once no face moves; run it before the fake clock goes.
		cleanup();
		vi.runOnlyPendingTimers();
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

describe("a choice and the preview", () => {
	const originalMatchMedia = window.matchMedia;
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as typeof window.matchMedia;
	});
	afterEach(() => {
		// The shared frame loop ends on its next frame once no face moves; run it before the fake clock goes.
		cleanup();
		vi.runOnlyPendingTimers();
		vi.restoreAllMocks();
		vi.useRealTimers();
		window.matchMedia = originalMatchMedia;
	});

	/** What is drawn: each piece's hidden copy behind or in front of the body keeps its last place. */
	const drawn = (el: Element) => {
		const copy = el.cloneNode(true) as Element;
		for (const hidden of copy.querySelectorAll('[display="none"]')) hidden.remove();
		return copy.innerHTML;
	};
	const body = (el: Element) => el.querySelector('[data-figure="body"]')!.getAttribute("transform");

	it("jumps when its row is hovered and plays its instrument once when picked", () => {
		const view = render(
			<button type="button">
				<BotMascot choice color="violet.drummer" className="h-6 w-7" />
			</button>,
		);
		const resting = drawn(view.container);
		const standing = body(view.container);
		fireEvent.pointerEnter(view.container.querySelector("button")!);
		act(() => vi.advanceTimersByTime(200));
		expect(body(view.container)).not.toBe(standing);
		// It lands (the jump is under 0.4 s), then settles on its springs.
		act(() => vi.advanceTimersByTime(1000));
		act(() => vi.advanceTimersByTime(3000));
		expect(drawn(view.container)).toBe(resting);
		fireEvent.click(view.container.querySelector("button")!);
		act(() => vi.advanceTimersByTime(600));
		expect(drawn(view.container)).not.toBe(resting);
		// It plays through (about 1.8 s), then settles back on its springs.
		act(() => vi.advanceTimersByTime(2000));
		act(() => vi.advanceTimersByTime(3000));
		expect(drawn(view.container)).toBe(resting);
	});

	it("a lively preview does one thing, stands by, then does another", () => {
		vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 0, top: 0, right: 96, bottom: 96, width: 96, height: 96, x: 0, y: 0, toJSON() {} });
		const view = render(<BotMascot lively color="violet" className="h-24 w-28" />);
		const hands = () => [...view.container.querySelectorAll('[data-part="item"]')].map((item) => item.getAttribute("transform")).join();
		const resting = hands();
		// Playing its instrument, 3 s in.
		act(() => void vi.advanceTimersByTime(3000));
		expect(hands()).not.toBe(resting);
		// Standing by between two moves, 6.5 s in.
		act(() => void vi.advanceTimersByTime(3500));
		expect(hands()).toBe(resting);
	});
});
