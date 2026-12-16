import { describe, expect, it } from "vitest";
import { COMPOSER_FIELD_MAX_FLOOR, composerDraftFromComposer, composerDraftIsLong, composerFieldMaxHeight, hiddenEdges, snapFieldToLines } from "./composerLayout";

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
	it("starts at the third line on Android, padding inside the field", () => {
		// The production line height (19) with the field's 24 of padding.
		expect(composerDraftIsLong(44, 24, 19)).toBe(false);
		expect(composerDraftIsLong(62, 24, 19)).toBe(false);
		expect(composerDraftIsLong(81, 24, 19)).toBe(true);
	});

	it("starts at the third line on iOS, padding outside the field", () => {
		// One line sits in the field's rounded-up 20 resting height.
		expect(composerDraftIsLong(20, 0, 19)).toBe(false);
		expect(composerDraftIsLong(38, 0, 19)).toBe(false);
		expect(composerDraftIsLong(57, 0, 19)).toBe(true);
		expect(composerDraftIsLong(56.5, 0, 19)).toBe(true);
	});

	it("follows a scaled line", () => {
		expect(composerDraftIsLong(24 + 38 * 2, 24, 38)).toBe(false);
		expect(composerDraftIsLong(24 + 38 * 3, 24, 38)).toBe(true);
	});
});

describe("draft from the composer", () => {
	it("ignores the editor's own keystrokes coming back", () => {
		expect(composerDraftFromComposer(["a", "ab", "abc"], "ab")).toEqual({ sent: ["abc"], take: false });
		expect(composerDraftFromComposer(["abc"], "abc")).toEqual({ sent: [], take: false });
	});

	it("takes a draft the composer changed itself", () => {
		expect(composerDraftFromComposer(["a", "ab"], "")).toEqual({ sent: [], take: true });
		expect(composerDraftFromComposer([], "restored text")).toEqual({ sent: [], take: true });
	});
});

describe("field snapped to lines", () => {
	it("leaves whole lines past the padding", () => {
		expect(snapFieldToLines(201, 24, 20)).toBe(204);
		expect(snapFieldToLines(192, 24, 20)).toBe(184);
		expect(snapFieldToLines(138, 24, 20)).toBe(144);
	});

	it("keeps at least one line", () => {
		expect(snapFieldToLines(30, 24, 20)).toBe(44);
	});

	it("follows a scaled line", () => {
		expect(snapFieldToLines(230, 24, 23)).toBe(231);
	});
});

describe("hidden edges", () => {
	it("hides nothing while the text fits", () => {
		expect(hiddenEdges(0, 300, 400, 12)).toEqual({ above: false, below: false });
	});

	it("shows more below at the top of a long draft", () => {
		expect(hiddenEdges(0, 900, 400, 12)).toEqual({ above: false, below: true });
	});

	it("shows more above at its end", () => {
		expect(hiddenEdges(500, 900, 400, 12)).toEqual({ above: true, below: false });
		expect(hiddenEdges(492, 900, 400, 12)).toEqual({ above: true, below: false });
	});

	it("shows both in the middle", () => {
		expect(hiddenEdges(250, 900, 400, 12)).toEqual({ above: true, below: true });
	});

	it("ignores a scroll within the padding", () => {
		expect(hiddenEdges(8, 900, 400, 12).above).toBe(false);
	});
});
