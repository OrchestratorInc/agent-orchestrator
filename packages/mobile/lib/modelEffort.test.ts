import { describe, expect, it } from "vitest";
import { effortGaugeNeedle, effortLabel, fallbackEffortIndex, isUltraEffort, magneticOffset, nearestStop, spawnEffortChoices, spawnEffortToSend, withFallbackEffort } from "./modelEffort";

describe("effort labels", () => {
	// Worded as desktop's effort menu words them (formatEffortLabel).
	it("names every level desktop knows as desktop does, and capitalizes the rest", () => {
		expect(["none", "minimal", "low", "medium", "high", "xhigh", "max"].map(effortLabel)).toEqual(["None", "Minimal", "Low", "Medium", "High", "Extra high", "Max"]);
		expect(effortLabel("XHigh")).toBe("Extra high");
		expect(effortLabel("turbo")).toBe("Turbo");
		expect(effortLabel("")).toBe("");
	});

	it("reads Extra high in a new task's choices", () => {
		expect(spawnEffortChoices({ efforts: ["high", "xhigh"] }, "xhigh").map((choice) => choice.label)).toEqual(["High", "Extra high"]);
	});
});

describe("new task effort choices", () => {
	const opus = { efforts: ["low", "medium", "high"], defaultEffort: "medium" };

	it("checks the model's default until a level is picked", () => {
		expect(spawnEffortChoices(opus, undefined)).toEqual([
			{ value: "low", label: "Low", selected: false },
			{ value: "medium", label: "Medium", selected: true },
			{ value: "high", label: "High", selected: false },
		]);
		expect(spawnEffortChoices(opus, "high").find((choice) => choice.selected)?.value).toBe("high");
	});

	// A level picked for another model is not this one's.
	it("falls back to the model's default, or the fallback level, for a level it does not take", () => {
		expect(spawnEffortChoices(opus, "max").find((choice) => choice.selected)?.value).toBe("medium");
		expect(spawnEffortChoices({ efforts: ["low", "medium", "high", "xhigh", "max"] }, undefined).find((choice) => choice.selected)?.value).toBe("medium");
		expect(spawnEffortChoices({ efforts: ["low", "high", "max"] }, "max").find((choice) => choice.selected)?.value).toBe("max");
	});

	it("offers nothing for a model that takes no effort", () => {
		expect(spawnEffortChoices({ efforts: [] }, undefined)).toEqual([]);
		expect(spawnEffortChoices(undefined, "high")).toEqual([]);
	});
});

describe("new task effort sent", () => {
	const opus = { efforts: ["low", "medium", "high"], defaultEffort: "medium" };
	const noDefault = { efforts: ["low", "medium", "high"] };

	it("leaves the model's own default to the model", () => {
		expect(spawnEffortToSend(spawnEffortChoices(opus, undefined), undefined, opus, false)).toBeUndefined();
	});

	it("sends a picked level, even the model's default", () => {
		expect(spawnEffortToSend(spawnEffortChoices(opus, "high"), "high", opus, false)).toBe("high");
		expect(spawnEffortToSend(spawnEffortChoices(opus, "medium"), "medium", opus, false)).toBe("medium");
	});

	it("sends the fallback shown for a running model that names no default", () => {
		expect(spawnEffortToSend(spawnEffortChoices(noDefault, undefined), undefined, noDefault, false)).toBe("medium");
	});

	// #7979: Standalone, "Default model", a catalog naming no default. The
	// levels shown are a stand-in's and no model is sent, so an untouched
	// gauge must send no effort, or the daemon has no model to check it against.
	it("sends no fallback drawn from a stand-in", () => {
		expect(spawnEffortToSend(spawnEffortChoices(noDefault, undefined), undefined, noDefault, true)).toBeUndefined();
	});

	// Tapping a level pins the stand-in as the model, and the level is sent.
	it("sends a level picked on the stand-in", () => {
		expect(spawnEffortToSend(spawnEffortChoices(noDefault, "high"), "high", noDefault, true)).toBe("high");
		expect(spawnEffortToSend(spawnEffortChoices(noDefault, "medium"), "medium", noDefault, false)).toBe("medium");
	});

	// Cloud's catalog names as a model's default the level the worker that
	// reported it ran at, not the level a new worker starts at, so the task
	// would run Claude's own default under a High it showed.
	it("sends the level shown on Cloud, the catalog's default too", () => {
		const recorded = { efforts: ["low", "medium", "high"], defaultEffort: "high" };
		expect(spawnEffortToSend(spawnEffortChoices(recorded, undefined), undefined, recorded, false, true)).toBe("high");
		expect(spawnEffortToSend(spawnEffortChoices(recorded, "high"), "high", recorded, false, true)).toBe("high");
		expect(spawnEffortToSend(spawnEffortChoices(noDefault, undefined), undefined, noDefault, true, true)).toBeUndefined();
	});

	it("sends nothing for a model that takes no effort", () => {
		expect(spawnEffortToSend([], "high", undefined, false)).toBeUndefined();
	});

	it("sends the level shown for a picked model when it isn't the agent's own", () => {
		const own = { efforts: ["medium", "high"], defaultEffort: "medium" };
		expect(spawnEffortToSend(spawnEffortChoices({ ...own, defaultEffort: "high" }, undefined), undefined, own, false)).toBe("high");
	});
});

describe("custom effort gauge", () => {
	const levels = (selected?: string) => ["low", "medium", "high", "xhigh", "max"].map((value) => ({ value, label: value, selected: value === selected }));

	it("points the needle at the chosen level, straight up with none", () => {
		expect(effortGaugeNeedle(levels())).toBe(90);
		expect(effortGaugeNeedle(levels("low"))).toBeGreaterThan(150);
		expect(effortGaugeNeedle(levels("max"))).toBeLessThan(30);
	});
});

describe("effort slider", () => {
	it("finds the stop nearest a point, clamped to the ends", () => {
		// Stops at 20, 70, 120, 170, 220.
		expect(nearestStop(20, 20, 50, 5)).toBe(0);
		expect(nearestStop(100, 20, 50, 5)).toBe(2);
		expect(nearestStop(400, 20, 50, 5)).toBe(4);
		expect(nearestStop(100, 20, 0, 5)).toBe(0);
	});

	it("pulls the blob toward its stop, hardest close in, meeting the finger halfway", () => {
		expect(magneticOffset(0, 50)).toBe(0);
		expect(magneticOffset(5, 50)).toBeCloseTo(1);
		expect(magneticOffset(-25, 50)).toBe(-25);
		expect(magneticOffset(10, 0)).toBe(0);
	});
});

describe("fallback effort", () => {
	it("takes Medium where the model has it", () => {
		expect(fallbackEffortIndex(["low", "medium", "high", "xhigh", "max"])).toBe(1);
		expect(fallbackEffortIndex(["minimal", "low", "Medium"])).toBe(2);
	});

	it("else the middle level, the first of two middles", () => {
		expect(fallbackEffortIndex(["low", "high", "max"])).toBe(1);
		expect(fallbackEffortIndex(["low", "high"])).toBe(0);
		expect(fallbackEffortIndex(["max"])).toBe(0);
	});

	it("checks it only when no level is checked", () => {
		const none = ["low", "medium", "high"].map((value) => ({ value, label: value, selected: false }));
		expect(withFallbackEffort(none).map((choice) => choice.selected)).toEqual([false, true, false]);
		const picked = none.map((choice) => ({ ...choice, selected: choice.value === "high" }));
		expect(withFallbackEffort(picked)).toEqual(picked);
		expect(withFallbackEffort([])).toEqual([]);
	});
});

describe("isUltraEffort", () => {
	it("is an agent's own top level past Max, by its name", () => {
		expect(["ultra", "Ultra", "ultra-high"].map(isUltraEffort)).toEqual([true, true, true]);
		expect(["max", "xhigh", "", undefined].map(isUltraEffort)).toEqual([false, false, false, false]);
	});
});
