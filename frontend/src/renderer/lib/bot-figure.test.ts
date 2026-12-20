import { describe, expect, it } from "vitest";
import { aimSprings, createSprings, FIGURES, figureTargets } from "./bot-figure";

const targets = (pose: Parameters<typeof figureTargets>[1]) => figureTargets(FIGURES.drummer, pose, () => {}, { value: 0 }, 0);

describe("the jump and fast turn from #12052", () => {
	it("lifts the body off its feet mid-jump and lands it", () => {
		expect(targets({ hop: 0 }).by).toBeGreaterThan(0);
		expect(targets({ hop: 1 }).by).toBeLessThan(0);
		expect(targets({}).by).toBe(0);
	});

	it("turns all the way round instead of taking the short way back", () => {
		const springs = createSprings();
		springs.yaw.x = Math.PI - 0.2;
		aimSprings(springs, targets({ spin: 2 }), false);
		// Ahead to 360°, not back to 0° the short way.
		expect(springs.yaw.t).toBeCloseTo(2 * Math.PI);
		springs.yaw.x = 2 * Math.PI;
		aimSprings(springs, targets({}), false);
		// Done: it faces front again without unwinding the turn.
		expect(springs.yaw.x).toBeCloseTo(0);
		expect(springs.yaw.t).toBe(0);
	});
});
