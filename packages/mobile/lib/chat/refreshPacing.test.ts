import { describe, expect, it } from "vitest";
import { MAX_GAP_MS } from "./replyPacer";
import { MAX_REFRESH_GAP_MS, nextRefreshCost, REFRESH_COST_FACTOR, REFRESH_INTERVAL_MS, refreshGapFor } from "./refreshPacing";

describe("refreshGapFor", () => {
	it("keeps the base pace while showing a read is cheap", () => {
		expect(refreshGapFor(0)).toBe(REFRESH_INTERVAL_MS);
		expect(refreshGapFor(30)).toBe(REFRESH_INTERVAL_MS);
		expect(refreshGapFor(REFRESH_INTERVAL_MS / REFRESH_COST_FACTOR)).toBe(REFRESH_INTERVAL_MS);
	});

	it("spaces reads by a multiple of what showing one costs", () => {
		expect(refreshGapFor(150)).toBe(150 * REFRESH_COST_FACTOR);
		expect(refreshGapFor(300)).toBe(Math.min(MAX_REFRESH_GAP_MS, 300 * REFRESH_COST_FACTOR));
	});

	it("never spaces reads further than the reply pacer takes as a burst rhythm", () => {
		expect(MAX_REFRESH_GAP_MS).toBeLessThanOrEqual(MAX_GAP_MS);
	});

	it("never waits longer than the cap, so a running turn still moves", () => {
		expect(refreshGapFor(1_500)).toBe(MAX_REFRESH_GAP_MS);
		expect(refreshGapFor(60_000)).toBe(MAX_REFRESH_GAP_MS);
	});

	it("treats a missing or nonsense cost as cheap", () => {
		expect(refreshGapFor(-5)).toBe(REFRESH_INTERVAL_MS);
		expect(refreshGapFor(Number.NaN)).toBe(REFRESH_INTERVAL_MS);
		expect(refreshGapFor(Number.POSITIVE_INFINITY)).toBe(REFRESH_INTERVAL_MS);
	});
});

describe("nextRefreshCost", () => {
	it("takes the first sample as it is", () => {
		expect(nextRefreshCost(0, 120)).toBe(120);
	});

	it("halves the way to each new sample", () => {
		expect(nextRefreshCost(400, 0)).toBe(200);
		expect(nextRefreshCost(100, 300)).toBe(200);
	});

	it("comes back to the base pace once showing reads is cheap again", () => {
		let cost = 800;
		for (let i = 0; i < 6; i++) cost = nextRefreshCost(cost, 20);
		expect(refreshGapFor(cost)).toBe(REFRESH_INTERVAL_MS);
	});

	it("ignores a sample that is not a duration", () => {
		expect(nextRefreshCost(200, -1)).toBe(200);
		expect(nextRefreshCost(200, Number.NaN)).toBe(200);
	});
});
