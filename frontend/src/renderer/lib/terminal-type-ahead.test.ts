import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as typeAhead from "./terminal-type-ahead";

beforeEach(() => {
	vi.useFakeTimers();
});

afterEach(() => {
	(document.activeElement as HTMLElement | null)?.blur();
	vi.runOnlyPendingTimers();
	vi.useRealTimers();
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

function open(tabId: string) {
	typeAhead.beginTerminalTypeAhead();
	typeAhead.bindTerminalTypeAhead(tabId);
}

function field(): HTMLTextAreaElement | null {
	return document.querySelector<HTMLTextAreaElement>("[data-terminal-type-ahead]");
}

function type(text: string) {
	const target = document.activeElement as HTMLTextAreaElement;
	target.value += text;
	target.dispatchEvent(new Event("input", { bubbles: true }));
}

function press(key: string, init: KeyboardEventInit = {}) {
	const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
	(document.activeElement ?? document.body).dispatchEvent(event);
	return event;
}

describe("terminal type-ahead", () => {
	it("holds what is typed before the terminal mounts and hands it over in order", () => {
		const setFocused = vi.spyOn(window.ao!.terminal, "setFocused");
		const opener = document.createElement("button");
		document.body.append(opener);
		opener.focus();

		open("pending-shell:1");
		expect(document.activeElement).toBe(field());
		expect(setFocused).toHaveBeenLastCalledWith(true);
		type("git status");
		press("Enter");
		press("c", { ctrlKey: true, code: "KeyC" });

		const sink = vi.fn();
		typeAhead.claimTerminalTypeAhead("pending-shell:1", sink);
		expect(sink.mock.calls).toEqual([
			["git status", "keyboard"],
			["\r", "keyboard"],
			["\x03", "keyboard"],
		]);

		type("x");
		expect(sink).toHaveBeenLastCalledWith("x", "keyboard");
		field()?.blur();
		expect(field()).toBeNull();
		expect(setFocused).toHaveBeenLastCalledWith(false);
	});

	it("does not take focus for a terminal the person did not open", () => {
		const composer = document.createElement("textarea");
		document.body.append(composer);
		composer.focus();

		typeAhead.bindTerminalTypeAhead("pending-shell:agent-split");

		expect(document.activeElement).toBe(composer);
		expect(field()).toBeNull();
	});

	it("lets go at once when the terminal fails to open", () => {
		open("pending-shell:1");
		type("ls");

		typeAhead.releaseTerminalTypeAhead("pending-shell:1");

		expect(field()).toBeNull();
		const sink = vi.fn();
		typeAhead.claimTerminalTypeAhead("pending-shell:1", sink);
		expect(sink).not.toHaveBeenCalled();
	});

	it("takes keys back from the new-tab button its menu returned focus to", () => {
		const plus = document.createElement("button");
		plus.dataset.terminalFocusHandoff = "true";
		document.body.append(plus);

		open("pending-shell:1");
		plus.focus();
		const space = press(" ");
		plus.focus();
		const enter = press("Enter");

		expect(space.defaultPrevented).toBe(true);
		expect(enter.defaultPrevented).toBe(true);
		expect(document.activeElement).toBe(field());
		const sink = vi.fn();
		typeAhead.claimTerminalTypeAhead("pending-shell:1", sink);
		expect(sink.mock.calls).toEqual([
			[" ", "keyboard"],
			["\r", "keyboard"],
		]);
	});

	it.each(["textarea", "button"])("stops holding keys once the person moves focus to a %s", (tag) => {
		const control = document.createElement(tag);
		control.setAttribute("aria-current", "page");
		document.body.append(control);

		open("pending-shell:1");
		type("ls");
		control.focus();
		const enter = press("Enter");

		expect(enter.defaultPrevented).toBe(false);
		expect(field()).toBeNull();
		expect(document.activeElement).toBe(control);
		const sink = vi.fn();
		typeAhead.claimTerminalTypeAhead("pending-shell:1", sink);
		expect(sink.mock.calls).toEqual([["ls", "keyboard"]]);
	});

	it("drops held keys no terminal claimed in time and gives up focus", () => {
		open("pending-shell:1");
		type("ls");

		vi.advanceTimersByTime(typeAhead.TYPE_AHEAD_CLAIM_MS);

		expect(field()).toBeNull();
		const sink = vi.fn();
		typeAhead.claimTerminalTypeAhead("pending-shell:1", sink);
		expect(sink).not.toHaveBeenCalled();
	});

	it("keeps each tab's keys for that tab", () => {
		open("pending-shell:1");
		type("one");
		open("pending-shell:2");
		type("two");

		const second = vi.fn();
		const first = vi.fn();
		typeAhead.claimTerminalTypeAhead("pending-shell:2", second);
		typeAhead.claimTerminalTypeAhead("pending-shell:1", first);
		expect(second.mock.calls).toEqual([["two", "keyboard"]]);
		expect(first.mock.calls).toEqual([["one", "keyboard"]]);
	});

	it("leaves focus in an open dialog alone", () => {
		const dialog = document.createElement("div");
		dialog.setAttribute("role", "dialog");
		const input = document.createElement("input");
		dialog.append(input);
		document.body.append(dialog);
		input.focus();

		open("pending-shell:1");

		expect(document.activeElement).toBe(input);
		expect(field()).toBeNull();
	});

	it("encodes the keys that type no text as the mounted terminal does", () => {
		const sequence = (key: string, init: KeyboardEventInit = {}) =>
			typeAhead.terminalKeySequence(new KeyboardEvent("keydown", { key, ...init }));
		expect(sequence("Backspace")).toBe("\x7f");
		expect(sequence("Backspace", { altKey: true })).toBe("\x1b\x7f");
		expect(sequence("Backspace", { ctrlKey: true })).toBe("\x1b\x7f");
		expect(sequence("ArrowLeft", { ctrlKey: true })).toBe("\x1b[1;5D");
		expect(sequence("Enter", { shiftKey: true })).toBe("\x1b\r");
		expect(sequence("Enter", { altKey: true })).toBe("\x1b\r");
		expect(sequence("Tab", { shiftKey: true })).toBe("\x1b[Z");
		expect(sequence("ArrowUp")).toBe("\x1b[A");
		expect(sequence("с", { ctrlKey: true, code: "KeyC" })).toBe("\x03");
		expect(sequence("t", { metaKey: true })).toBeNull();
		expect(sequence("T", { ctrlKey: true, shiftKey: true, code: "KeyT" })).toBeNull();
		expect(sequence("a")).toBeNull();
	});
});
