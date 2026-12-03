import { describe, expect, it } from "vitest";
import { CLOUD_SUGGESTIONS_RANGES, cloudSuggestionsFromOffering, DEFAULT_CLOUD_SUGGESTIONS_CONFIG, parseCloudSuggestionsConfig } from "../config";

describe("parseCloudSuggestionsConfig", () => {
	it("uses the SPEC defaults when the server sends nothing", () => {
		for (const raw of [undefined, null, "on", 7, [], [1, 2]]) {
			expect(parseCloudSuggestionsConfig(raw)).toEqual(DEFAULT_CLOUD_SUGGESTIONS_CONFIG);
		}
		expect(DEFAULT_CLOUD_SUGGESTIONS_CONFIG).toEqual({
			enabled: true,
			workersMin: 4,
			memoryUsedPct: 85,
			onBattery: true,
			parallelSessionsMin: 5,
			longSessionMinutes: 30,
			batteryLowPct: 20,
			lidClosed: true,
			snoozeDays: 7,
			maxPerSession: 1,
			requireGithubRemote: true,
			tileCopySplitPct: 50,
		});
	});

	it("overrides only the fields the server sends", () => {
		expect(parseCloudSuggestionsConfig({ workersMin: 6, onBattery: false })).toEqual({ ...DEFAULT_CLOUD_SUGGESTIONS_CONFIG, workersMin: 6, onBattery: false });
	});

	it("takes every field when all are valid", () => {
		const all = {
			enabled: false,
			workersMin: 2,
			memoryUsedPct: 70,
			onBattery: false,
			parallelSessionsMin: 8,
			longSessionMinutes: 45,
			batteryLowPct: 15,
			lidClosed: false,
			snoozeDays: 0,
			maxPerSession: 3,
			requireGithubRemote: false,
			tileCopySplitPct: 100,
		};
		expect(parseCloudSuggestionsConfig(all)).toEqual(all);
	});

	it("drops invalid values field by field", () => {
		const parsed = parseCloudSuggestionsConfig({
			enabled: "false",
			workersMin: "6",
			memoryUsedPct: 140,
			parallelSessionsMin: Number.NaN,
			longSessionMinutes: Number.POSITIVE_INFINITY,
			batteryLowPct: -5,
			snoozeDays: 400,
			maxPerSession: null,
			lidClosed: 1,
			tileCopySplitPct: 101,
		});
		expect(parsed).toEqual(DEFAULT_CLOUD_SUGGESTIONS_CONFIG);
	});

	it("rounds fractional numbers and keeps the range ends", () => {
		expect(parseCloudSuggestionsConfig({ workersMin: 4.6, snoozeDays: 0, memoryUsedPct: 100 })).toMatchObject({ workersMin: 5, snoozeDays: 0, memoryUsedPct: 100 });
		for (const [key, [min, max]] of Object.entries(CLOUD_SUGGESTIONS_RANGES)) {
			expect(parseCloudSuggestionsConfig({ [key]: min })[key as keyof typeof CLOUD_SUGGESTIONS_RANGES]).toBe(min);
			expect(parseCloudSuggestionsConfig({ [key]: max })[key as keyof typeof CLOUD_SUGGESTIONS_RANGES]).toBe(max);
		}
	});

	it("ignores unknown fields", () => {
		expect(parseCloudSuggestionsConfig({ futureKnob: 3 })).toEqual(DEFAULT_CLOUD_SUGGESTIONS_CONFIG);
	});

	it("never shares the defaults object", () => {
		const parsed = parseCloudSuggestionsConfig(undefined);
		parsed.workersMin = 99;
		expect(DEFAULT_CLOUD_SUGGESTIONS_CONFIG.workersMin).toBe(4);
	});
});

describe("cloudSuggestionsFromOffering", () => {
	it("reads the field off any offering shape", () => {
		expect(cloudSuggestionsFromOffering({ providers: [], cloudSuggestions: { workersMin: 3 } })).toEqual({ workersMin: 3 });
		expect(cloudSuggestionsFromOffering({ providers: [] })).toBeUndefined();
		expect(cloudSuggestionsFromOffering(undefined)).toBeUndefined();
		expect(cloudSuggestionsFromOffering("x")).toBeUndefined();
	});
});
