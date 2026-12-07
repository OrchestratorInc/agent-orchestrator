import { describe, expect, it } from "vitest";
import { COMPOSER_FIELD_MAX_FLOOR, composerDraftIsLong, composerFieldMaxHeight } from "./composerLayout";

describe("composer field cap", () => {
	it("follows the window on a phone", () => {
		expect(composerFieldMaxHeight(914)).toBe(201);
		expect(composerFieldMaxHeight(874)).toBe(192);
	});

	it("never drops below the old six-line cap on short windows", () => {
		expect(composerFieldMaxHeight(667)).toBe(147);
		expect(composerFieldMaxHeight(390)).toBe(COMPOSER_FIELD_MAX_FLOOR);
	});

	it("stops growing on tall tablets", () => {
		expect(composerFieldMaxHeight(1366)).toBe(300);
	});

	it("keeps the old cap when the window is unknown", () => {
		expect(composerFieldMaxHeight(undefined)).toBe(COMPOSER_FIELD_MAX_FLOOR);
		expect(composerFieldMaxHeight(Number.NaN)).toBe(COMPOSER_FIELD_MAX_FLOOR);
	});
});

describe("long draft", () => {
	it("starts at the third line", () => {
		expect(composerDraftIsLong(44, 44, 20)).toBe(false);
		expect(composerDraftIsLong(64, 44, 20)).toBe(false);
		expect(composerDraftIsLong(84, 44, 20)).toBe(true);
	});
});
