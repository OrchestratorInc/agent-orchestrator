// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CloudCpCloudSuggestions } from "../../cloud-cp/types";
import { CLOUD_SUGGESTIONS_RANGES, cloudSuggestionsConfigFor, cloudSuggestionsFromOffering, DEFAULT_CLOUD_SUGGESTIONS_CONFIG, parseCloudSuggestionsConfig } from "../config";

describe("parseCloudSuggestionsConfig", () => {
	it("uses the SPEC defaults when the server sends nothing", () => {
		// The wire value is checked again whatever the contract says it is.
		for (const raw of [undefined, null, "on", 7, [], [1, 2]]) {
			expect(parseCloudSuggestionsConfig(raw as CloudCpCloudSuggestions)).toEqual(DEFAULT_CLOUD_SUGGESTIONS_CONFIG);
		}
		expect(DEFAULT_CLOUD_SUGGESTIONS_CONFIG).toEqual({
			enabled: true,
			workersMin: 4,
			memoryUsedPct: 85,
			diskFreeGb: 5,
			onBattery: true,
			parallelSessionsMin: 5,
			longSessionMinutes: 30,
			batteryLowPct: 20,
			lidClosed: true,
			snoozeDays: 7,
			maxPerSession: 1,
			requireGithubRemote: true,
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
			diskFreeGb: 20,
			onBattery: false,
			parallelSessionsMin: 8,
			longSessionMinutes: 45,
			batteryLowPct: 15,
			lidClosed: false,
			snoozeDays: 0,
			maxPerSession: 3,
			requireGithubRemote: false,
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
		} as unknown as CloudCpCloudSuggestions);
		expect(parsed).toEqual(DEFAULT_CLOUD_SUGGESTIONS_CONFIG);
	});

	it("rounds fractional numbers and keeps the range ends", () => {
		expect(parseCloudSuggestionsConfig({ workersMin: 4.6, snoozeDays: 0, memoryUsedPct: 100 })).toMatchObject({ workersMin: 5, snoozeDays: 0, memoryUsedPct: 100 });
		for (const [key, [min, max]] of Object.entries(CLOUD_SUGGESTIONS_RANGES)) {
			expect(parseCloudSuggestionsConfig({ [key]: min } as CloudCpCloudSuggestions)[key as keyof typeof CLOUD_SUGGESTIONS_RANGES]).toBe(min);
			expect(parseCloudSuggestionsConfig({ [key]: max } as CloudCpCloudSuggestions)[key as keyof typeof CLOUD_SUGGESTIONS_RANGES]).toBe(max);
		}
	});

	it("ignores unknown fields", () => {
		expect(parseCloudSuggestionsConfig({ futureKnob: 3 } as CloudCpCloudSuggestions)).toEqual(DEFAULT_CLOUD_SUGGESTIONS_CONFIG);
	});

	it("never shares the defaults object", () => {
		const parsed = parseCloudSuggestionsConfig(undefined);
		parsed.workersMin = 99;
		expect(DEFAULT_CLOUD_SUGGESTIONS_CONFIG.workersMin).toBe(4);
	});
});

describe("cloudSuggestionsFromOffering", () => {
	it("reads the field off the org's offering", () => {
		expect(cloudSuggestionsFromOffering({ cloudSuggestions: { workersMin: 3 } })).toEqual({ workersMin: 3 });
		expect(cloudSuggestionsFromOffering({})).toBeUndefined();
		expect(cloudSuggestionsFromOffering(undefined)).toBeUndefined();
		expect(cloudSuggestionsFromOffering(null)).toBeUndefined();
	});
});

describe("cloudSuggestionsConfigFor", () => {
	it("fails closed signed in when the control plane predates offering.cloudSuggestions, or while it loads", () => {
		// An older control plane (production before it sends the object) must not
		// get suggestions with the client's defaults: a move it may refuse.
		expect(cloudSuggestionsConfigFor({}, true)).toEqual({ ...DEFAULT_CLOUD_SUGGESTIONS_CONFIG, enabled: false });
		expect(cloudSuggestionsConfigFor(undefined, true).enabled).toBe(false);
	});

	it("takes the fields the server sends over the defaults, and its switch", () => {
		expect(cloudSuggestionsConfigFor({ cloudSuggestions: { workersMin: 3 } }, true)).toEqual({ ...DEFAULT_CLOUD_SUGGESTIONS_CONFIG, workersMin: 3 });
		expect(cloudSuggestionsConfigFor({ cloudSuggestions: {} }, true).enabled).toBe(true);
		expect(cloudSuggestionsConfigFor({ cloudSuggestions: { enabled: false } }, true).enabled).toBe(false);
	});

	it("keeps the defaults signed out, as before", () => {
		expect(cloudSuggestionsConfigFor(undefined, false)).toEqual(DEFAULT_CLOUD_SUGGESTIONS_CONFIG);
	});
});
