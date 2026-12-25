import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type TypeAhead = typeof import("./terminal-type-ahead");

let typeAhead: TypeAhead;
const previousAO = window.ao;

beforeEach(async () => {
	vi.resetModules();
	window.ao = {} as typeof window.ao;
	typeAhead = await import("./terminal-type-ahead");
});

afterEach(() => {
	vi.useRealTimers();
	window.ao = previousAO;
	document.body.innerHTML = "";
});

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
		const opener = document.createElement("button");
		document.body.append(opener);
		opener.focus();

		typeAhead.bindTerminalTypeAhead("pending-shell:1");
		expect(document.activeElement).toBe(field());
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
	});

	it("takes keys back from the new-tab button its menu returned focus to", () => {
		const plus = document.createElement("button");
		plus.dataset.terminalFocusHandoff = "true";
		document.body.append(plus);

		typeAhead.bindTerminalTypeAhead("pending-shell:1");
		plus.focus();
		const enter = press("Enter");

		expect(enter.defaultPrevented).toBe(true);
		expect(document.activeElement).toBe(field());
		const sink = vi.fn();
		typeAhead.claimTerminalTypeAhead("pending-shell:1", sink);
		expect(sink).toHaveBeenCalledWith("\r", "keyboard");
	});

	it("stops holding keys once the person moves focus to another control", () => {
		const composer = document.createElement("textarea");
		document.body.append(composer);

		typeAhead.bindTerminalTypeAhead("pending-shell:1");
		type("ls");
		composer.focus();
		const enter = press("Enter");

		expect(enter.defaultPrevented).toBe(false);
		expect(field()).toBeNull();
		expect(document.activeElement).toBe(composer);
		const sink = vi.fn();
		typeAhead.claimTerminalTypeAhead("pending-shell:1", sink);
		expect(sink.mock.calls).toEqual([["ls", "keyboard"]]);
	});

	it("drops held keys no terminal claimed in time and gives up focus", () => {
		vi.useFakeTimers();
		typeAhead.bindTerminalTypeAhead("pending-shell:1");
		type("ls");

		vi.advanceTimersByTime(typeAhead.TYPE_AHEAD_CLAIM_MS);

		expect(field()).toBeNull();
		const sink = vi.fn();
		typeAhead.claimTerminalTypeAhead("pending-shell:1", sink);
		expect(sink).not.toHaveBeenCalled();
	});

	it("keeps each tab's keys for that tab", () => {
		typeAhead.bindTerminalTypeAhead("pending-shell:1");
		type("one");
		typeAhead.bindTerminalTypeAhead("pending-shell:2");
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

		typeAhead.bindTerminalTypeAhead("pending-shell:1");

		expect(document.activeElement).toBe(input);
		expect(field()).toBeNull();
	});

	it("encodes the keys that type no text as a terminal does", () => {
		const sequence = (key: string, init: KeyboardEventInit = {}) =>
			typeAhead.terminalKeySequence(new KeyboardEvent("keydown", { key, ...init }));
		expect(sequence("Backspace")).toBe("\x7f");
		expect(sequence("Backspace", { altKey: true })).toBe("\x1b\x7f");
		expect(sequence("Tab", { shiftKey: true })).toBe("\x1b[Z");
		expect(sequence("ArrowUp")).toBe("\x1b[A");
		expect(sequence("с", { ctrlKey: true, code: "KeyC" })).toBe("\x03");
		expect(sequence("t", { metaKey: true })).toBeNull();
		expect(sequence("T", { ctrlKey: true, shiftKey: true, code: "KeyT" })).toBeNull();
		expect(sequence("a")).toBeNull();
	});
});
