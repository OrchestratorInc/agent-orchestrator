// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { BELL_RING_SPRING, BELL_RING_VELOCITY, EASE_DRAWER, EASE_IN_OUT, EASE_OUT, MOTION_MS, cssEase, springSwing, stepSpring, type SpringState } from "./motion";

// Paths from the frontend root, where vitest runs.
const tokens = readFileSync(resolve(process.cwd(), "src/styles/foundations.generated.css"), "utf8");
const styles = readFileSync(resolve(process.cwd(), "src/renderer/styles.css"), "utf8");

function cssValue(source: string, name: string): string {
	const match = source.match(new RegExp(`${name}:\\s*([^;]+);`));
	if (!match) throw new Error(`${name} not found`);
	return match[1].trim();
}

describe("motion tokens", () => {
	it("mirrors the CSS duration scale", () => {
		for (const [step, ms] of Object.entries(MOTION_MS)) {
			expect(cssValue(tokens, `--duration-${step}`)).toBe(`${ms}ms`);
		}
	});

	it("mirrors the CSS easing curves", () => {
		expect(cssValue(tokens, "--ease-out")).toBe(cssEase(EASE_OUT));
		expect(cssValue(tokens, "--ease-in-out")).toBe(cssEase(EASE_IN_OUT));
		expect(cssValue(tokens, "--ease-drawer")).toBe(cssEase(EASE_DRAWER));
	});

	it("exposes every duration step to Tailwind's duration-* utilities", () => {
		for (const step of Object.keys(MOTION_MS)) {
			expect(cssValue(styles, `--transition-duration-${step}`)).toBe(`var(--duration-${step})`);
		}
	});
});

describe("SHELL_SPRING", () => {
	const run = (state: SpringState, target: number, frames: number) => {
		const xs: number[] = [];
		for (let i = 0; i < frames && !stepSpring(state, target, 1 / 60); i += 1) xs.push(state.x);
		xs.push(state.x);
		return xs;
	};

	it("lands on its target without overshooting, settling in about the shell step", () => {
		const state = { x: 0, v: 0 };
		const xs = run(state, 500, 120);
		expect(Math.max(...xs)).toBeLessThanOrEqual(500);
		expect(state).toEqual({ x: 500, v: 0 });
		// 98% of the way there by about MOTION_MS.shell.
		const nearly = xs.findIndex((x) => x >= 490);
		expect(((nearly + 1) / 60) * 1000).toBeLessThanOrEqual(MOTION_MS.shell + 40);
	});

	it("keeps its momentum when reversed mid-flight, then turns back smoothly", () => {
		const state = { x: 0, v: 0 };
		// About 45% of the way: mid-flight for a sweep that lands in about 12 frames.
		run(state, 500, 3);
		const turnAt = state.x;
		stepSpring(state, 0, 1 / 60);
		expect(state.x).toBeGreaterThan(turnAt);
		run(state, 0, 120);
		expect(state).toEqual({ x: 0, v: 0 });
	});
});

describe("BELL_RING_SPRING", () => {
	it("swings out about 15°, back past centre in ever smaller swings, and lands on 0 in under a second", () => {
		const { values, durationMs } = springSwing(BELL_RING_SPRING, BELL_RING_VELOCITY);
		expect(values[0]).toBe(0);
		expect(values.at(-1)).toBe(0);
		expect(durationMs).toBeGreaterThan(500);
		expect(durationMs).toBeLessThan(1000);
		// The peak of each swing, in order, keeps its side alternating and its size shrinking.
		const peaks: number[] = [];
		for (let index = 1; index < values.length - 1; index++) {
			const value = values[index];
			if (Math.abs(value) >= Math.abs(values[index - 1]) && Math.abs(value) > Math.abs(values[index + 1])) peaks.push(value);
		}
		expect(peaks.length).toBeGreaterThanOrEqual(3);
		expect(peaks[0]).toBeGreaterThan(12);
		expect(peaks[0]).toBeLessThan(18);
		for (let index = 1; index < peaks.length; index++) {
			expect(Math.sign(peaks[index])).toBe(-Math.sign(peaks[index - 1]));
			expect(Math.abs(peaks[index])).toBeLessThan(Math.abs(peaks[index - 1]));
		}
	});
});
