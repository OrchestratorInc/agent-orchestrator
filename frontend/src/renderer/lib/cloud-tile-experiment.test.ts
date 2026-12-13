// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../hooks/useCloudOffering", () => ({ useCloudOffering: () => ({ org: undefined }) }));

import { installTileCopyBucket, resetTileCopyBucketForTest } from "./cloud-tile-bucket";
import { DEFAULT_TILE_COPY_SPLIT_PCT, placementCloudCopy, tileCopySplitPct, tileCopyVariant } from "./cloud-tile-experiment";

function memoryStorage(initial: Record<string, string> = {}) {
	const values = new Map(Object.entries(initial));
	return {
		getItem: vi.fn((key: string) => values.get(key) ?? null),
		setItem: vi.fn((key: string, value: string) => void values.set(key, value)),
		values,
	};
}

beforeEach(() => {
	// The test setup pins the control copy for every other test; these read the real draw.
	resetTileCopyBucketForTest(undefined);
});

describe("tileCopySplitPct", () => {
	it("defaults to 50 when the offering sends none", () => {
		expect(DEFAULT_TILE_COPY_SPLIT_PCT).toBe(50);
		expect(tileCopySplitPct(undefined)).toBe(50);
		expect(tileCopySplitPct({})).toBe(50);
		expect(tileCopySplitPct({ cloudSuggestions: {} })).toBe(50);
		expect(tileCopySplitPct({ cloudSuggestions: { tileCopySplitPct: Number.NaN } })).toBe(50);
		expect(tileCopySplitPct({ cloudSuggestions: { tileCopySplitPct: "70" as unknown as number } })).toBe(50);
	});

	it("takes the server's share, kept between 0 and 100", () => {
		expect(tileCopySplitPct({ cloudSuggestions: { tileCopySplitPct: 0 } })).toBe(0);
		expect(tileCopySplitPct({ cloudSuggestions: { tileCopySplitPct: 100 } })).toBe(100);
		expect(tileCopySplitPct({ cloudSuggestions: { tileCopySplitPct: 25.4 } })).toBe(25);
		expect(tileCopySplitPct({ cloudSuggestions: { tileCopySplitPct: 150 } })).toBe(100);
		expect(tileCopySplitPct({ cloudSuggestions: { tileCopySplitPct: -5 } })).toBe(0);
	});
});

describe("installTileCopyBucket", () => {
	it("draws once per install and keeps it", () => {
		const storage = memoryStorage();
		const random = vi.fn(() => 0.42);
		expect(installTileCopyBucket(storage, random)).toBe(42);
		expect(storage.values.get("ao.experiments.cloudTileCopy.bucket")).toBe("42");
		resetTileCopyBucketForTest();
		// A later launch reads the stored bucket instead of drawing again.
		expect(installTileCopyBucket(storage, () => 0.9)).toBe(42);
		expect(random).toHaveBeenCalledTimes(1);
	});

	it("draws again over an invalid stored bucket", () => {
		const storage = memoryStorage({ "ao.experiments.cloudTileCopy.bucket": "250" });
		expect(installTileCopyBucket(storage, () => 0.07)).toBe(7);
		expect(storage.values.get("ao.experiments.cloudTileCopy.bucket")).toBe("7");
	});

	it("keeps one bucket for the run without storage", () => {
		const broken = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
		expect(installTileCopyBucket(broken, () => 0.31)).toBe(31);
		expect(installTileCopyBucket(broken, () => 0.99)).toBe(31);
	});

	it("never draws 100", () => {
		expect(installTileCopyBucket(memoryStorage(), () => 0.999999)).toBe(99);
	});
});

describe("tileCopyVariant", () => {
	const buckets = Array.from({ length: 100 }, (_, bucket) => bucket);
	const benefit = (split: number) => buckets.filter((bucket) => tileCopyVariant(split, bucket) === "benefit").length;

	it("shows the new copy to nobody at 0 and everybody at 100", () => {
		expect(benefit(0)).toBe(0);
		expect(benefit(100)).toBe(100);
	});

	it("splits installs at the share", () => {
		expect(benefit(50)).toBe(50);
		expect(benefit(20)).toBe(20);
		expect(tileCopyVariant(50, 49)).toBe("benefit");
		expect(tileCopyVariant(50, 50)).toBe("control");
	});

	it("keeps an install's variant while the split stays", () => {
		const storage = memoryStorage();
		const first = tileCopyVariant(50, installTileCopyBucket(storage, () => 0.12));
		resetTileCopyBucketForTest();
		expect(tileCopyVariant(50, installTileCopyBucket(storage, () => 0.88))).toBe(first);
	});
});

describe("placementCloudCopy", () => {
	it("keeps the earlier wording and no badge for control", () => {
		expect(placementCloudCopy("control", { kind: "free", minutes: 60 })).toEqual({
			title: "createProject.placementCloud",
			hint: "createProject.placementCloudDesc",
			badge: null,
		});
	});

	it("names Orchestrator Cloud with its benefit and price badge for the new copy", () => {
		expect(placementCloudCopy("benefit", { kind: "free", minutes: 60 })).toEqual({
			title: "createProject.placementCloudBenefit",
			hint: "createProject.placementCloudBenefitDesc",
			badge: { kind: "free", minutes: 60 },
		});
		expect(placementCloudCopy("benefit", { kind: "starter" }).badge).toEqual({ kind: "starter" });
		expect(placementCloudCopy("benefit", null).badge).toBeNull();
	});
});
