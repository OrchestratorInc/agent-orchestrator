import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FIGURES, figureFrame, type FigureFrame } from "../../../shared/orchestrator/bot-figure";
import { idleFrames } from "../../../shared/orchestrator/bot-idle";
import { createLiveFigure, stillSprings } from "./liveFigure";

const figure = FIGURES.tuner;
const front = figureFrame(figure, stillSprings(figure), 0, 0);
const total = idleFrames.reduce((sum, [duration]) => sum + duration, 0);

describe("createLiveFigure", () => {
	let frames: FigureFrame[];
	const last = () => frames[frames.length - 1];
	beforeEach(() => {
		frames = [];
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
		vi.setSystemTime(0);
		// Frames 16 ms apart, on the fake clock.
		vi.stubGlobal("requestAnimationFrame", (step: (time: number) => void) => setTimeout(() => step(Date.now()), 16));
		vi.stubGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) => clearTimeout(id));
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});
	const make = () => createLiveFigure(figure, (frame) => frames.push(frame));

	it("turns under a finger, and comes back to the front once let go", () => {
		const live = make();
		live.drag(48, 0, 96);
		vi.advanceTimersByTime(400);
		// A quarter turn: edge on, so the front with its eyes is out of view.
		expect(last().eyes.every((eye) => eye.kind === "hidden")).toBe(true);
		live.release(0, 96);
		vi.advanceTimersByTime(4000);
		expect(last()).toEqual(front);
	});

	it("comes back to the front when let go while the idle loop rests", () => {
		const live = make();
		live.setIdle(true);
		vi.advanceTimersByTime(32);
		live.drag(48, 0, 96);
		vi.advanceTimersByTime(32);
		live.release(0, 96);
		// The loop's first hold (480 ms) is a rest; the turn is well on its way back within it.
		vi.advanceTimersByTime(380);
		expect(last().eyes.some((eye) => eye.kind !== "hidden")).toBe(true);
	});

	it("swings on a nudge and settles, asking for no frame once still", () => {
		const live = make();
		live.nudge();
		vi.advanceTimersByTime(100);
		expect(last().side).not.toBe(front.side);
		vi.advanceTimersByTime(4000);
		expect(last()).toEqual(front);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("plays the desktop's idle loop, full turn and all, until stopped", () => {
		const live = make();
		live.setIdle(true);
		vi.advanceTimersByTime(total);
		// Past edge on, the back faces out and no eye shows.
		expect(frames.some((frame) => frame.eyes.every((eye) => eye.kind === "hidden"))).toBe(true);
		live.stop();
		expect(vi.getTimerCount()).toBe(0);
		const count = frames.length;
		vi.advanceTimersByTime(1000);
		expect(frames.length).toBe(count);
	});

	it("starts mid-thought, keeps thinking while its orchestrator works, then settles facing front", () => {
		vi.setSystemTime(8000);
		const live = make();
		live.setThinking(true);
		expect(frames).toHaveLength(1);
		expect(last()).not.toEqual(front);
		vi.advanceTimersByTime(3000);
		const count = frames.length;
		vi.advanceTimersByTime(1000);
		// Half the usual rate, and it never rests: about 30 of 62 frames drawn.
		expect(frames.length - count).toBeGreaterThan(25);
		expect(frames.length - count).toBeLessThan(36);
		live.setThinking(false);
		vi.advanceTimersByTime(5000);
		expect(last()).toEqual(front);
		expect(vi.getTimerCount()).toBe(0);
	});
});
