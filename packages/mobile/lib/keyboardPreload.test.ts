import { describe, expect, it } from "vitest";
import { shouldPreloadKeyboard } from "./keyboardPreload";

const idle = { shownSinceLaunch: false, visible: false, focusedTarget: -1 };

describe("shouldPreloadKeyboard", () => {
	it("loads the keyboard when none has shown and nothing has focus", () => {
		expect(shouldPreloadKeyboard(idle)).toBe(true);
	});

	it("leaves a keyboard that has already shown alone", () => {
		expect(shouldPreloadKeyboard({ ...idle, shownSinceLaunch: true })).toBe(false);
		expect(shouldPreloadKeyboard({ ...idle, visible: true })).toBe(false);
	});

	it("never takes focus from a field, as with a hardware keyboard that shows none", () => {
		expect(shouldPreloadKeyboard({ ...idle, focusedTarget: 42 })).toBe(false);
	});
});
