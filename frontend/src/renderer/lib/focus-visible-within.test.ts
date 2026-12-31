import { afterEach, describe, expect, it, vi } from "vitest";
import { FOCUS_VISIBLE_WITHIN, installFocusVisibleWithin, KEYBOARD_FOCUS, resetFocusVisibleWithinForTests, syncFocusVisibleWithin } from "./focus-visible-within";

function build() {
	document.body.innerHTML = `<div id="row"><div id="actions"><button id="action">x</button></div></div><button id="other">y</button>`;
	return {
		row: document.getElementById("row")!,
		actions: document.getElementById("actions")!,
		action: document.getElementById("action") as HTMLButtonElement,
		other: document.getElementById("other") as HTMLButtonElement,
	};
}

/** jsdom has no notion of keyboard vs mouse focus, so decide :focus-visible here. */
function focusVisible(visible: boolean) {
	const matches = Element.prototype.matches;
	return vi.spyOn(Element.prototype, "matches").mockImplementation(function (this: Element, selector: string) {
		if (selector === ":focus-visible") return visible && this === document.activeElement;
		return matches.call(this, selector);
	});
}

afterEach(() => {
	resetFocusVisibleWithinForTests();
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

describe("focus-visible-within", () => {
	it("marks every ancestor of the keyboard-focused element below <body>", () => {
		const { row, actions, action } = build();
		focusVisible(true);
		action.focus();
		syncFocusVisibleWithin();
		expect(row.hasAttribute(FOCUS_VISIBLE_WITHIN)).toBe(true);
		expect(actions.hasAttribute(FOCUS_VISIBLE_WITHIN)).toBe(true);
		expect(action.hasAttribute(FOCUS_VISIBLE_WITHIN)).toBe(false);
		expect(document.body.hasAttribute(FOCUS_VISIBLE_WITHIN)).toBe(false);
	});

	it("marks nothing for mouse focus", () => {
		const { row, action } = build();
		focusVisible(false);
		action.focus();
		syncFocusVisibleWithin();
		expect(row.hasAttribute(FOCUS_VISIBLE_WITHIN)).toBe(false);
	});

	it("moves the marks when focus moves and clears them when it leaves", () => {
		const { row, action, other } = build();
		focusVisible(true);
		action.focus();
		syncFocusVisibleWithin();
		other.focus();
		syncFocusVisibleWithin();
		expect(row.hasAttribute(FOCUS_VISIBLE_WITHIN)).toBe(false);
		other.blur();
		syncFocusVisibleWithin();
		expect(document.querySelectorAll(`[${FOCUS_VISIBLE_WITHIN}]`)).toHaveLength(0);
	});

	it("lets go of the old ancestors when the focused element is removed", () => {
		vi.useFakeTimers();
		try {
			const { row, actions, action } = build();
			focusVisible(true);
			action.focus();
			syncFocusVisibleWithin();
			actions.remove();
			vi.advanceTimersByTime(250);
			expect(row.hasAttribute(FOCUS_VISIBLE_WITHIN)).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("rings only the element a key press moved focus to", () => {
		const { action, other } = build();
		installFocusVisibleWithin();
		action.focus();
		expect(action.hasAttribute(KEYBOARD_FOCUS)).toBe(false);
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
		other.focus();
		expect(other.hasAttribute(KEYBOARD_FOCUS)).toBe(false);
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab" }));
		action.focus();
		expect(action.hasAttribute(KEYBOARD_FOCUS)).toBe(true);
		other.focus();
		expect(action.hasAttribute(KEYBOARD_FOCUS)).toBe(false);
		expect(other.hasAttribute(KEYBOARD_FOCUS)).toBe(true);
		const pointerMove = (movementX: number) => document.dispatchEvent(Object.assign(new Event("pointermove"), { movementX, movementY: 0 }));
		pointerMove(0);
		action.focus();
		expect(action.hasAttribute(KEYBOARD_FOCUS)).toBe(true);
		pointerMove(4);
		expect(action.hasAttribute(KEYBOARD_FOCUS)).toBe(true);
		other.focus();
		expect(other.hasAttribute(KEYBOARD_FOCUS)).toBe(false);
		document.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }));
		action.focus();
		other.focus();
		expect(other.hasAttribute(KEYBOARD_FOCUS)).toBe(true);
		document.dispatchEvent(new Event("pointerdown"));
		expect(other.hasAttribute(KEYBOARD_FOCUS)).toBe(false);
		action.focus();
		expect(action.hasAttribute(KEYBOARD_FOCUS)).toBe(false);
	});
});
