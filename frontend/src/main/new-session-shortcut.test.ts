// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { CLOSE_SHELL_TERMINAL_SHORTCUT_CHANNEL, APP_SHORTCUT_CHANNEL, KEYBOARD_SHORTCUTS_HELP_CHANNEL, NEXT_SESSION_SHORTCUT_CHANNEL, NEXT_TAB_SHORTCUT_CHANNEL, NEW_SESSION_SHORTCUT_CHANNEL, NEW_SHELL_TERMINAL_SHORTCUT_CHANNEL, OPEN_SETTINGS_SHORTCUT_CHANNEL, PREVIOUS_SESSION_SHORTCUT_CHANNEL, PREVIOUS_TAB_SHORTCUT_CHANNEL, TERMINAL_FONT_SIZE_SHORTCUT_CHANNEL, ARTIFACT_ZOOM_SHORTCUT_CHANNEL, ARTIFACT_ESCAPE_CHANNEL, defaultShortcutBindings, type AppShortcutId } from "../shared/shortcuts";
import { attachAppShortcuts, attachShellReloadGuard } from "./app-shortcuts";
import { toggleAppDevTools } from "./app-devtools";

type InputEvent = {
	key: string;
	// Physical key (Electron input.code), needed for chords whose character is
	// layout-shifted, e.g. Ctrl+Shift+` reports key "~" but code "Backquote".
	code?: string;
	control: boolean;
	meta: boolean;
	shift: boolean;
	alt: boolean;
	type: "keyDown" | "keyUp";
	isAutoRepeat?: boolean;
	isComposing?: boolean;
};

function fakeSource() {
	let handler: ((event: { preventDefault: () => void }, input: InputEvent) => void) | undefined;
	return {
		on(channel: string, listener: typeof handler) {
			if (channel === "before-input-event") handler = listener;
			return this;
		},
		emit(input: Partial<InputEvent> & { key: string }) {
			const event = { preventDefault: vi.fn() };
			handler?.(event, {
				control: false,
				meta: false,
				shift: false,
				alt: false,
				type: "keyDown",
				...input,
			});
			return event;
		},
	};
}

function fakeTarget() {
	return { focus: vi.fn(), send: vi.fn() };
}

describe("attachAppShortcuts", () => {
	it.each([false, true])("leaves default and custom selection shortcuts to the renderer (Mac: %s)", isMac => {
		const source = fakeSource(), target = fakeTarget();
		attachAppShortcuts(source, isMac, target);
		expect(source.emit({ key: "l", control: !isMac, meta: isMac }).preventDefault).not.toHaveBeenCalled();
		attachAppShortcuts(source, isMac, target, false, () => ({ "add-selection-to-chat": [{ key: "j", ctrl: !isMac, meta: isMac, shift: true, alt: true }] }));
		expect(source.emit({ key: "j", control: !isMac, meta: isMac, shift: true, alt: true }).preventDefault).not.toHaveBeenCalled();
		expect(target.send).not.toHaveBeenCalled();
		expect(target.focus).not.toHaveBeenCalled();
	});
	it("routes Ctrl+Shift+I to shell DevTools when no Browser view is available", async () => {
		const source = fakeSource();
		const target = { ...fakeTarget(), toggleDevTools: vi.fn() };
		const browserHost = { toggleDevToolsForLastFocused: vi.fn().mockResolvedValue(null) };
		let toggle: Promise<void> | undefined;
		attachAppShortcuts(source, false, target, false, () => ({}), () => false, () => true, (id) => {
			if (id === "toggle-browser-devtools") toggle = toggleAppDevTools(browserHost, () => target, true);
		});

		const event = source.emit({ key: "I", control: true, shift: true });
		source.emit({ key: "I", control: true, shift: true, type: "keyUp" });
		await toggle;

		expect(event.preventDefault).toHaveBeenCalledOnce();
		expect(target.toggleDevTools).toHaveBeenCalledOnce();
		expect(target.send).not.toHaveBeenCalled();
	});

	it("forwards and prevents default on the main-window chord", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, false, target);

		const event = source.emit({ key: "N", control: true, shift: true });

		expect(target.send).toHaveBeenCalledWith(NEW_SESSION_SHORTCUT_CHANNEL);
		expect(target.focus).not.toHaveBeenCalled();
		expect(event.preventDefault).toHaveBeenCalledTimes(1);
	});

	it("forwards the macOS command chord", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, true, target);

		source.emit({ key: "n", meta: true });

		expect(target.send).toHaveBeenCalledWith(NEW_SESSION_SHORTCUT_CHANNEL);
	});

	it("focuses a separate shell target before forwarding", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, false, target, true);

		source.emit({ key: "N", control: true, shift: true });

		expect(target.focus).toHaveBeenCalledTimes(1);
		expect(target.send).toHaveBeenCalledWith(NEW_SESSION_SHORTCUT_CHANNEL);
		expect(target.focus.mock.invocationCallOrder[0]).toBeLessThan(target.send.mock.invocationCallOrder[0]);
	});

	it("ignores non-matching chords and key-up events", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, false, target);

		source.emit({ key: "n", control: true });
		source.emit({ key: "N", control: true, shift: true, type: "keyUp" });
		source.emit({ key: "x", control: true, shift: true });

		expect(target.send).not.toHaveBeenCalled();
	});

	it("ignores auto-repeat so holding the combo fires once", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, false, target);

		source.emit({ key: "N", control: true, shift: true });
		source.emit({ key: "N", control: true, shift: true, isAutoRepeat: true });
		source.emit({ key: "N", control: true, shift: true, isAutoRepeat: true });

		expect(target.send).toHaveBeenCalledTimes(1);
	});

	it.each([
		["macOS", true, { key: "t", meta: true }],
		["Windows/Linux", false, { key: "t", control: true }],
	])("forwards the new-shell-terminal chord on %s", (_name, isMac, input) => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, isMac, target);

		source.emit(input);

		expect(target.send).toHaveBeenCalledWith(NEW_SHELL_TERMINAL_SHORTCUT_CHANNEL);
	});

	it.each([
		["macOS", true, { key: "w", meta: true }],
		["Windows/Linux", false, { key: "w", control: true }],
	])("forwards and consumes the close-shell-terminal chord on %s", (_name, isMac, input) => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, isMac, target);

		const event = source.emit(input);

		expect(target.send).toHaveBeenCalledWith(CLOSE_SHELL_TERMINAL_SHORTCUT_CHANNEL);
		expect(event.preventDefault).toHaveBeenCalledOnce();
	});

	it("consumes auto-repeat chords without re-firing so held ⌘W cannot reach menu Close", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, false, target);

		const handledRepeat = source.emit({ key: "w", control: true, isAutoRepeat: true });
		expect(handledRepeat.preventDefault).toHaveBeenCalledOnce();
		expect(target.send).not.toHaveBeenCalled();

		const rejectedSource = fakeSource();
		const rejectedTarget = fakeTarget();
		attachAppShortcuts(rejectedSource, false, rejectedTarget, false, () => ({}), () => false, (id) => id !== "close-shell-terminal");
		const rejectedRepeat = rejectedSource.emit({ key: "w", control: true, isAutoRepeat: true });
		expect(rejectedRepeat.preventDefault).toHaveBeenCalledOnce();
		expect(rejectedTarget.send).not.toHaveBeenCalled();
	});

	it("consumes terminal tab chords when a browser context rejects them", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, false, target, false, () => ({}), () => false, (id) => id !== "close-shell-terminal");

		const event = source.emit({ key: "w", control: true });

		expect(target.send).not.toHaveBeenCalled();
		// Still preventDefault so a racing listener cannot open/close a terminal,
		// and so Chromium does not treat the chord as an unhandled accelerator.
		expect(event.preventDefault).toHaveBeenCalledOnce();
	});

	it("forwards keyboard-shortcut help on each platform", () => {
		const windowsSource = fakeSource();
		const windowsTarget = fakeTarget();
		attachAppShortcuts(windowsSource, false, windowsTarget);
		windowsSource.emit({ key: "/", control: true });

		const macSource = fakeSource();
		const macTarget = fakeTarget();
		attachAppShortcuts(macSource, true, macTarget);
		macSource.emit({ key: "/", meta: true });

		expect(windowsTarget.send).toHaveBeenCalledWith(KEYBOARD_SHORTCUTS_HELP_CHANNEL);
		expect(macTarget.send).toHaveBeenCalledWith(KEYBOARD_SHORTCUTS_HELP_CHANNEL);
	});

	it.each([
		["settings", { key: ",", control: true }, OPEN_SETTINGS_SHORTCUT_CHANNEL],
		["previous session", { key: "PageUp", control: true }, PREVIOUS_SESSION_SHORTCUT_CHANNEL],
		["next session", { key: "PageDown", control: true }, NEXT_SESSION_SHORTCUT_CHANNEL],
		["previous tab", { key: "Tab", control: true, shift: true }, PREVIOUS_TAB_SHORTCUT_CHANNEL],
		["next tab", { key: "Tab", control: true }, NEXT_TAB_SHORTCUT_CHANNEL],
	] as const)("forwards the Windows/Linux %s shortcut", (_label, input, channel) => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, false, target);

		const event = source.emit(input);

		expect(target.send).toHaveBeenCalledWith(channel);
		expect(event.preventDefault).toHaveBeenCalledTimes(1);
	});

	it.each([
		["macOS", true, "toggle-sidebar", { key: "b", meta: true }],
		["macOS", true, "toggle-terminal", { key: "`", code: "Backquote", control: true }],
		["macOS", true, "toggle-terminal", { key: "j", meta: true }],
		["macOS", true, "toggle-diff", { key: "Î", code: "KeyD", alt: true, shift: true }],
		["macOS", true, "toggle-inspector", { key: "B", meta: true, shift: true }],
		["macOS", true, "toggle-inspector", { key: "b", code: "KeyB", meta: true, alt: true }],
		["macOS", true, "command-palette", { key: "k", meta: true }],
		["macOS", true, "command-palette", { key: "P", meta: true, shift: true }],
		["macOS", true, "quick-open-file", { key: "p", meta: true }],
		["macOS", true, "reopen-closed-tab", { key: "T", meta: true, shift: true }],
		["macOS", true, "history-back", { key: "[", code: "BracketLeft", meta: true }],
		["macOS", true, "history-forward", { key: "]", code: "BracketRight", meta: true }],
		["macOS", true, "archive-session", { key: "A", meta: true, shift: true }],
		["macOS", true, "open-in-editor", { key: "o", meta: true }],
		["macOS", true, "copy-session-path", { key: "C", meta: true, shift: true }],
		["macOS", true, "model-picker", { key: "M", meta: true, shift: true }],
		["macOS", true, "open-orchestrator", { key: "O", meta: true, shift: true }],
		["macOS", true, "previous-attention-session", { key: "ArrowUp", meta: true, alt: true, shift: true }],
		["macOS", true, "next-attention-session", { key: "ArrowDown", meta: true, alt: true, shift: true }],
		["Windows/Linux", false, "history-back", { key: "ArrowLeft", alt: true }],
		["Windows/Linux", false, "toggle-terminal", { key: "`", code: "Backquote", control: true }],
	] as const)("forwards %s %s through the generic channel", (_platform, isMac, id, input) => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, isMac, target);

		const event = source.emit(input);

		expect(target.send).toHaveBeenCalledWith(APP_SHORTCUT_CHANNEL, { id });
		expect(event.preventDefault).toHaveBeenCalledTimes(1);
	});

	it.each([
		["previous session", { key: "{", code: "BracketLeft", meta: true, shift: true }, PREVIOUS_SESSION_SHORTCUT_CHANNEL],
		["next session", { key: "}", code: "BracketRight", meta: true, shift: true }, NEXT_SESSION_SHORTCUT_CHANNEL],
		["previous session alias", { key: "ArrowUp", meta: true, alt: true }, PREVIOUS_SESSION_SHORTCUT_CHANNEL],
		["next session alias", { key: "ArrowDown", meta: true, alt: true }, NEXT_SESSION_SHORTCUT_CHANNEL],
		["previous tab alias", { key: "ArrowLeft", meta: true, alt: true }, PREVIOUS_TAB_SHORTCUT_CHANNEL],
		["next tab alias", { key: "ArrowRight", meta: true, alt: true }, NEXT_TAB_SHORTCUT_CHANNEL],
	] as const)("forwards the macOS %s shortcut", (_label, input, channel) => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, true, target);

		source.emit(input);

		expect(target.send).toHaveBeenCalledWith(channel);
	});

	it("reports each claimed chord by id before its action, once per press", () => {
		const source = fakeSource();
		const target = fakeTarget();
		const order: string[] = [];
		target.send.mockImplementation((channel: string) => order.push(channel));
		const onPressed = vi.fn((id: string) => order.push(`pressed:${id}`));
		attachAppShortcuts(source, true, target, false, undefined, undefined, undefined, undefined, undefined, undefined, undefined, onPressed);

		source.emit({ key: "}", code: "BracketRight", meta: true, shift: true });
		// A held chord repeats without running or counting again.
		source.emit({ key: "}", code: "BracketRight", meta: true, shift: true, isAutoRepeat: true });
		// Find is left to the page, which counts it itself.
		source.emit({ key: "f", meta: true });
		// Not a shortcut.
		source.emit({ key: "q", shift: true });

		expect(onPressed).toHaveBeenCalledExactlyOnceWith("next-session");
		expect(order).toEqual(["pressed:next-session", NEXT_SESSION_SHORTCUT_CHANNEL]);
	});

	it.each([1, 5, 9])("sends the zero-based index for jump-to-session with digit %i", (digit) => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, true, target);

		source.emit({ key: String(digit), meta: true });

		expect(target.send).toHaveBeenCalledWith(APP_SHORTCUT_CHANNEL, { id: "jump-to-session", index: digit - 1 });
	});

	it.each(["k", "p"])("lets a focused terminal keep plain Ctrl+%s on Windows/Linux", (key) => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, false, target, false, () => ({}), () => false, () => true, undefined, () => true);

		const event = source.emit({ key, control: true });

		expect(target.send).not.toHaveBeenCalled();
		expect(event.preventDefault).not.toHaveBeenCalled();
	});

	it.each([
		["Ctrl+T", { key: "t", control: true }],
		["Ctrl+W", { key: "w", control: true }],
		["Ctrl+B", { key: "b", control: true }],
		["Ctrl+/", { key: "/", control: true }],
		["Alt+Left", { key: "ArrowLeft", alt: true }],
		["Alt+Right", { key: "ArrowRight", alt: true }],
	])("lets a focused terminal keep %s on Windows/Linux", (_label, input) => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, false, target, false, () => ({}), () => false, () => true, undefined, () => true);

		const event = source.emit(input);

		expect(target.send).not.toHaveBeenCalled();
		expect(event.preventDefault).not.toHaveBeenCalled();
	});

	it.each([
		["Ctrl+Shift+W", { key: "W", control: true, shift: true }, CLOSE_SHELL_TERMINAL_SHORTCUT_CHANNEL, undefined],
		["Ctrl+Shift+`", { key: "~", code: "Backquote", control: true, shift: true }, NEW_SHELL_TERMINAL_SHORTCUT_CHANNEL, undefined],
		["Ctrl+Shift+E", { key: "E", control: true, shift: true }, APP_SHORTCUT_CHANNEL, { id: "toggle-sidebar" }],
		["Ctrl+Shift+B", { key: "B", control: true, shift: true }, APP_SHORTCUT_CHANNEL, { id: "toggle-inspector" }],
		["Ctrl+Shift+P", { key: "P", control: true, shift: true }, APP_SHORTCUT_CHANNEL, { id: "command-palette" }],
		["Ctrl+Shift+N", { key: "N", control: true, shift: true }, NEW_SESSION_SHORTCUT_CHANNEL, undefined],
		["Ctrl+Shift+T", { key: "T", control: true, shift: true }, APP_SHORTCUT_CHANNEL, { id: "reopen-closed-tab" }],
		["Ctrl+Shift+D", { key: "D", control: true, shift: true }, APP_SHORTCUT_CHANNEL, { id: "toggle-diff" }],
		["Ctrl+Shift+A", { key: "A", control: true, shift: true }, APP_SHORTCUT_CHANNEL, { id: "archive-session" }],
		["Ctrl+Shift+O", { key: "O", control: true, shift: true }, APP_SHORTCUT_CHANNEL, { id: "open-in-editor" }],
		["Ctrl+Shift+L", { key: "L", control: true, shift: true }, APP_SHORTCUT_CHANNEL, { id: "copy-session-path" }],
		["Ctrl+Shift+M", { key: "M", control: true, shift: true }, APP_SHORTCUT_CHANNEL, { id: "model-picker" }],
		["Ctrl+Shift+G", { key: "G", control: true, shift: true }, APP_SHORTCUT_CHANNEL, { id: "open-orchestrator" }],
	])("keeps %s live with a focused terminal on Windows/Linux", (_label, input, channel, payload) => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, false, target, false, () => ({}), () => false, () => true, undefined, () => true);

		const event = source.emit(input);

		expect(target.send).toHaveBeenCalledWith(...(payload ? [channel, payload] : [channel]));
		expect(event.preventDefault).toHaveBeenCalledOnce();
	});

	it("never forwards Ctrl+Shift+C/V/U or Alt+Shift chords to the app", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, false, target, false, () => ({}), () => false, () => true, undefined, () => true);

		for (const input of [
			{ key: "C", control: true, shift: true },
			{ key: "V", control: true, shift: true },
			{ key: "U", control: true, shift: true },
			{ key: "Shift", alt: true, shift: true },
			{ key: "Shift", control: true, shift: true },
		]) {
			expect(source.emit(input).preventDefault).not.toHaveBeenCalled();
		}
		expect(target.send).not.toHaveBeenCalled();
	});

	it("does not fire app shortcuts from AltGr characters (Ctrl+Alt) with or without a terminal", () => {
		for (const terminalFocused of [true, false]) {
			const source = fakeSource();
			const target = fakeTarget();
			attachAppShortcuts(source, false, target, false, () => ({}), () => false, () => true, undefined, () => terminalFocused);
			for (const input of [
				{ key: "@", code: "KeyQ" },
				{ key: "{", code: "Digit7" },
				{ key: "ł", code: "KeyL" },
				{ key: "b", code: "KeyB" },
				{ key: "t", code: "KeyT" },
				{ key: "w", code: "KeyW" },
			]) {
				const event = source.emit({ ...input, control: true, alt: true });
				expect(event.preventDefault).not.toHaveBeenCalled();
			}
			// Ctrl+ArrowLeft (word jump) is not Alt+Left.
			source.emit({ key: "ArrowLeft", control: true });
			expect(target.send).not.toHaveBeenCalled();
		}
	});

	it("leaves a custom bare chord of a terminal-yielding command to the terminal, but forwards its Shift form (issue #8420)", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(
			source, false, target, false,
			() => ({ "command-palette": [
				{ key: "j", ctrl: true, meta: false, shift: false, alt: false },
				{ key: "j", ctrl: true, meta: false, shift: true, alt: false },
			] }),
			() => false, () => true, undefined, () => true,
		);

		const bare = source.emit({ key: "j", control: true });
		expect(bare.preventDefault).not.toHaveBeenCalled();
		expect(target.send).not.toHaveBeenCalled();

		const shifted = source.emit({ key: "J", control: true, shift: true });
		expect(target.send).toHaveBeenCalledExactlyOnceWith(APP_SHORTCUT_CHANNEL, { id: "command-palette" });
		expect(shifted.preventDefault).toHaveBeenCalledOnce();
	});

	it.each([
		["add a binding to Quick open", "quick-open-file", { key: "p", control: true }, "add"],
		["remove a binding from Command palette", "command-palette", { key: "k", control: true }, "remove"],
		["add a binding to Back", "history-back", { key: "ArrowLeft", alt: true }, "add"],
		["move Ctrl+Shift+P to another command", "command-palette", { key: "k", control: true }, "conflict"],
	] satisfies [string, AppShortcutId, Partial<InputEvent> & { key: string }, string][])(
		"keeps the retained shell binding when Settings would %s",
		(_label, id, input, edit) => {
			const source = fakeSource(), target = fakeTarget();
			const defaults = defaultShortcutBindings(id, false);
			const custom = { key: "o", ctrl: true, meta: false, shift: true, alt: true };
			const overrides = {
				[id]: edit === "add" ? [...defaults, custom] : defaults.filter((binding) => !binding.shift),
				...(edit === "conflict" ? { "toggle-terminal": [{ key: "p", ctrl: true, meta: false, shift: true, alt: false }] } : {}),
			};
			attachAppShortcuts(source, false, target, false, () => overrides, () => false, () => true, undefined, () => true);
			expect(source.emit(input).preventDefault).not.toHaveBeenCalled();
			expect(target.send).not.toHaveBeenCalled();
		},
	);

	it("leaves a custom bare readline chord to a focused terminal", () => {
		const source = fakeSource(), target = fakeTarget();
		const overrides = {
			"toggle-sidebar": [...defaultShortcutBindings("toggle-sidebar", false), { key: "e", ctrl: true, meta: false, shift: false, alt: false }],
		};
		attachAppShortcuts(source, false, target, false, () => overrides, () => false, () => true, undefined, () => true);
		expect(source.emit({ key: "e", control: true }).preventDefault).not.toHaveBeenCalled();
		expect(target.send).not.toHaveBeenCalled();
	});

	it("still opens the palette from a focused terminal on macOS", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, true, target, false, () => ({}), () => false, () => true, undefined, () => true);

		source.emit({ key: "k", meta: true });

		expect(target.send).toHaveBeenCalledWith(APP_SHORTCUT_CHANNEL, { id: "command-palette" });
	});

	it("reads live user overrides without reattaching the listener", () => {
		const source = fakeSource();
		const target = fakeTarget();
		let overrides = {};
		attachAppShortcuts(source, false, target, false, () => overrides);

		source.emit({ key: "`", code: "Backquote", control: true });
		overrides = {
			"toggle-terminal": [
				{ key: "j", ctrl: true, meta: false, shift: false, alt: false },
			],
		};
		source.emit({ key: "`", code: "Backquote", control: true });
		source.emit({ key: "j", control: true });

		expect(target.send).toHaveBeenCalledTimes(2);
		expect(target.send).toHaveBeenLastCalledWith(APP_SHORTCUT_CHANNEL, { id: "toggle-terminal" });
	});

	it("does not intercept application shortcuts while a binding is being recorded", () => {
		const source = fakeSource();
		const target = fakeTarget();
		let recording = true;
		attachAppShortcuts(source, false, target, false, () => ({}), () => recording);

		const recordingEvent = source.emit({ key: "/", control: true });
		recording = false;
		const activeEvent = source.emit({ key: "/", control: true });

		expect(recordingEvent.preventDefault).not.toHaveBeenCalled();
		expect(activeEvent.preventDefault).toHaveBeenCalledTimes(1);
		expect(target.send).toHaveBeenCalledTimes(1);
		expect(target.send).toHaveBeenCalledWith(KEYBOARD_SHORTCUTS_HELP_CHANNEL);
	});

	it.each([
		["macOS", true, { key: "=", code: "Equal", meta: true }],
		["Windows/Linux", false, { key: "+", code: "Equal", control: true }],
	] as const)("routes primary-modifier plus/minus to the focused terminal on %s and preserves app zoom otherwise", (_platform, isMac, input) => {
		const source = fakeSource();
		const target = fakeTarget();
		let terminalFocused = true;
		attachAppShortcuts(
			source,
			isMac,
			target,
			false,
			() => ({}),
			() => false,
			() => true,
			undefined,
			() => terminalFocused,
		);

		const focusedEvent = source.emit(input);

		expect(focusedEvent.preventDefault).toHaveBeenCalledOnce();
		expect(target.send).toHaveBeenCalledWith(TERMINAL_FONT_SIZE_SHORTCUT_CHANNEL, 1);

		target.send.mockClear();
		terminalFocused = false;
		const appZoomEvent = source.emit(
			isMac
				? { key: "-", code: "Minus", meta: true }
				: { key: "-", code: "Minus", control: true },
		);

		expect(appZoomEvent.preventDefault).not.toHaveBeenCalled();
		expect(target.send).not.toHaveBeenCalled();
	});

	it.each([
		{ key: ";", code: "Semicolon", shift: true },
		{ key: ":", code: "Semicolon", shift: true },
		{ key: "^", code: "Equal", shift: false },
	])("routes the macOS JIS zoom-in alias $key/$code to the focused terminal", (input) => {
		const source = fakeSource();
		const target = fakeTarget();
		let terminalFocused = true;
		attachAppShortcuts(source, true, target, false, () => ({}), () => false, () => true, undefined, () => terminalFocused);

		expect(source.emit({ key: ";", code: "Semicolon", meta: true }).preventDefault).not.toHaveBeenCalled();
		expect(source.emit({ ...input, meta: true }).preventDefault).toHaveBeenCalledOnce();
		expect(target.send).toHaveBeenCalledExactlyOnceWith(TERMINAL_FONT_SIZE_SHORTCUT_CHANNEL, 1);

		terminalFocused = false;
		expect(source.emit({ ...input, meta: true }).preventDefault).not.toHaveBeenCalled();
		expect(target.send).toHaveBeenCalledTimes(1);
	});

	it("honors custom app bindings before the JIS terminal alias", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(source, true, target, false, () => ({
			"open-settings": [{ key: ":", ctrl: false, meta: true, shift: true, alt: false }],
		}), () => false, () => true, undefined, () => true);

		expect(source.emit({ key: ":", code: "Semicolon", meta: true, shift: true }).preventDefault).toHaveBeenCalledOnce();
		expect(target.send).toHaveBeenCalledExactlyOnceWith(OPEN_SETTINGS_SHORTCUT_CHANNEL);
	});

	it.each([
		["macOS", true, "meta"],
		["Windows/Linux", false, "control"],
	] as const)("claims zoom chords for an engaged artifact viewer on %s, ahead of the app's View zoom", (_platform, isMac, modifier) => {
		const source = fakeSource();
		const target = fakeTarget();
		const primary = modifier === "meta" ? { meta: true } : { control: true };
		let engaged = true;
		attachAppShortcuts(source, isMac, target, false, () => ({}), () => false, () => true, undefined, () => false, () => false, () => engaged);

		for (const [input, action] of [
			[{ key: "=", code: "Equal" }, "in"],
			[{ key: "-", code: "Minus" }, "out"],
			[{ key: "0", code: "Digit0" }, "reset"],
		] as const) {
			const event = source.emit({ ...input, ...primary });
			expect(event.preventDefault).toHaveBeenCalledOnce();
			expect(target.send).toHaveBeenLastCalledWith(ARTIFACT_ZOOM_SHORTCUT_CHANNEL, action);
		}

		// Not engaged, the chord is the app's View zoom again.
		target.send.mockClear();
		engaged = false;
		const appZoomEvent = source.emit({ key: "=", code: "Equal", ...primary });
		expect(appZoomEvent.preventDefault).not.toHaveBeenCalled();
		expect(target.send).not.toHaveBeenCalled();
	});

	it("reports Escape, without consuming it, while a full-screen artifact viewer or preview is open", () => {
		const source = fakeSource();
		const target = fakeTarget();
		let armed = true;
		let recording = false;
		attachAppShortcuts(source, false, target, false, () => ({}), () => recording, () => true, undefined, () => false, () => false, () => false, () => {}, () => armed);

		// The framed page still receives the key.
		expect(source.emit({ key: "Escape", code: "Escape" }).preventDefault).not.toHaveBeenCalled();
		expect(target.send).toHaveBeenCalledExactlyOnceWith(ARTIFACT_ESCAPE_CHANNEL);

		target.send.mockClear();
		for (const modifier of [{ control: true }, { meta: true }, { shift: true }, { alt: true }]) {
			source.emit({ key: "Escape", code: "Escape", ...modifier });
		}
		source.emit({ key: "Escape", code: "Escape", isAutoRepeat: true });
		// Escape that cancels an IME composition in the page is the page's alone.
		source.emit({ key: "Escape", code: "Escape", isComposing: true });
		source.emit({ key: "Escape", code: "Escape", type: "keyUp" });
		recording = true;
		source.emit({ key: "Escape", code: "Escape" });
		recording = false;
		armed = false;
		source.emit({ key: "Escape", code: "Escape" });
		expect(target.send).not.toHaveBeenCalledWith(ARTIFACT_ESCAPE_CHANNEL);
	});

	it("lets a focused terminal without font resizing keep Ctrl+W while app zoom stays free", () => {
		const source = fakeSource();
		const target = fakeTarget();
		attachAppShortcuts(
			source,
			false,
			target,
			false,
			() => ({}),
			() => false,
			() => true,
			undefined,
			() => true,
			() => false,
		);

		const closeEvent = source.emit({ key: "w", code: "KeyW", control: true });
		expect(closeEvent.preventDefault).not.toHaveBeenCalled();
		expect(target.send).not.toHaveBeenCalled();

		const zoomEvent = source.emit({ key: "+", code: "Equal", control: true });
		expect(zoomEvent.preventDefault).not.toHaveBeenCalled();
		expect(target.send).not.toHaveBeenCalled();
	});
});


describe("packaged shell reload guard", () => {
	it.each([
		[true, { key: "r", meta: true }],
		[true, { key: "R", meta: true, shift: true }],
		[false, { key: "r", control: true }],
		[false, { key: "R", control: true, shift: true }],
		[false, { key: "F5", control: true }],
	] as const)("allows recording reload chords and resumes blocking afterwards on isMac=%s with %j", (isMac, input) => {
		const source = fakeSource();
		let recording = false;
		attachShellReloadGuard(source, isMac, () => false, () => recording);

		expect(source.emit(input).preventDefault).toHaveBeenCalledOnce();
		recording = true;
		expect(source.emit(input).preventDefault).not.toHaveBeenCalled();
		recording = false;
		expect(source.emit(input).preventDefault).toHaveBeenCalledOnce();
	});

	it.each([
		[true, { key: "r", meta: true }],
		[true, { key: "R", meta: true, shift: true }],
		[false, { key: "r", control: true }],
		[false, { key: "R", control: true, shift: true }],
		[false, { key: "F5" }],
		[false, { key: "F5", control: true }],
		[true, { key: "F5", shift: true }],
	] as const)("blocks reload on isMac=%s with %j", (isMac, input) => {
		const source = fakeSource();
		attachShellReloadGuard(source, isMac);
		expect(source.emit(input).preventDefault).toHaveBeenCalledOnce();
	});

	it("leaves browser address-bar reloads to the guarded browser menu", () => {
		const source = fakeSource();
		attachShellReloadGuard(source, true, () => true);
		expect(source.emit({ key: "r", meta: true }).preventDefault).not.toHaveBeenCalled();
		expect(source.emit({ key: "R", meta: true, shift: true }).preventDefault).not.toHaveBeenCalled();
		expect(source.emit({ key: "F5" }).preventDefault).toHaveBeenCalledOnce();
	});

	it.each([
		[true, { key: "r", control: true }],
		[true, { key: "r" }],
		[true, { key: "r", meta: true, alt: true }],
		[false, { key: "r", meta: true }],
		[false, { key: "c", control: true }],
	] as const)("preserves terminal and editing chords on isMac=%s with %j", (isMac, input) => {
		const source = fakeSource();
		attachShellReloadGuard(source, isMac);
		expect(source.emit(input).preventDefault).not.toHaveBeenCalled();
	});
});
