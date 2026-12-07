import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserCommand } from "../browserTransport";

const platform = vi.hoisted(() => ({ OS: "ios" as "ios" | "android" }));
const handle = vi.hoisted(() => ({ blur: vi.fn() }));
const keyboard = vi.hoisted(() => ({ visible: true }));

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	const TextInput = React.forwardRef((props: object, ref) => {
		React.useImperativeHandle(ref, () => handle);
		return React.createElement("TextInput", props);
	});
	return { Platform: platform, StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 }, Text: host("Text"), TextInput, View: host("View") };
});
vi.mock("react-native-keyboard-controller", async () => {
	const React = await import("react");
	return {
		KeyboardStickyView: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("KeyboardStickyView", props, children),
		useKeyboardState: (select: (state: { isVisible: boolean }) => unknown) => select({ isVisible: keyboard.visible }),
	};
});
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: (_target, name) => `theme.${String(name)}` });
	return { useTheme: () => theme, useThemeState: () => ({ scheme: "dark" }), useThemedStyles: (factory: (value: unknown) => unknown) => factory(theme) };
});
vi.mock("../ui", async () => {
	const React = await import("react");
	return { Button: (props: object) => React.createElement("Button", props) };
});

import { PageKeyboardFallback } from "./PageKeyboardFallback";
import { TEXT_CHUNK } from "./pageTyping";

let screen: ReactTestRenderer | undefined;
let sent: BrowserCommand[];
let closed: number;

function render() {
	act(() => { screen = create(<PageKeyboardFallback send={(command) => sent.push(command)} onClose={() => { closed++; }} />); });
}
const field = () => screen!.root.findAll((node) => (node.type as unknown) === "TextInput")[0]!;
const key = (name: string) => [
	{ type: "input", payload: { kind: "key", phase: "down", key: name, code: name } },
	{ type: "input", payload: { kind: "key", phase: "up", key: name, code: name } },
];

beforeEach(() => {
	sent = [];
	closed = 0;
	platform.OS = "ios";
	keyboard.visible = true;
	handle.blur.mockClear();
});
afterEach(() => {
	act(() => screen?.unmount());
	screen = undefined;
	vi.restoreAllMocks();
});

describe("PageKeyboardFallback", () => {
	// The field it types into might be a password: every field is treated as one.
	it("keeps nothing on iOS: no suggestions, learning, autofill or Save Password", () => {
		render();
		expect(field().props).toMatchObject({
			autoFocus: true,
			keyboardType: "default",
			autoCorrect: false,
			spellCheck: false,
			autoCapitalize: "none",
			autoComplete: "off",
			textContentType: "oneTimeCode",
			importantForAutofill: "no",
			contextMenuHidden: true,
			keyboardAppearance: "dark",
		});
		expect(field().props.value).toBeUndefined();
	});

	it("uses Android's password keyboard, which suggests and learns nothing", () => {
		platform.OS = "android";
		render();
		expect(field().props).toMatchObject({ keyboardType: "visible-password", importantForAutofill: "no", autoCorrect: false });
	});

	it("sends each keystroke to the page and keeps none of it", () => {
		const logged: unknown[] = [];
		for (const method of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, method).mockImplementation((...args) => { logged.push(...args); });
		render();
		act(() => field().props.onChangeText("s"));
		act(() => field().props.onChangeText("s3cret"));
		expect(sent).toEqual([
			{ type: "input", payload: { kind: "text", value: "s" } },
			{ type: "input", payload: { kind: "text", value: "3cret" } },
		]);
		// The input it is typed into is hidden and never given a value to show.
		expect(field().props.value).toBeUndefined();
		expect(JSON.stringify(logged)).not.toContain("3cret");
		const shown = screen!.root.findAll((node) => (node.type as unknown) === "Text").map((node) => node.props.children);
		expect(JSON.stringify(shown)).not.toContain("3cret");
	});

	// Found on iOS (267's run): the input kept its text, each change reported
	// the whole value, and the page got "a", "ad", "ada"… in full.
	it("sends only what changed when the input reports its whole value", () => {
		render();
		for (const value of ["a", "ad", "ada", "ada@", "ada@e"]) act(() => field().props.onChangeText(value));
		act(() => field().props.onChangeText("ada@"));
		expect(sent).toEqual([
			...["a", "d", "a", "@", "e"].map((value) => ({ type: "input", payload: { kind: "text", value } })),
			...key("Backspace"),
		]);
		// Backspace in a non-empty input arrives as a change, not as a second key.
		act(() => field().props.onKeyPress({ nativeEvent: { key: "Backspace" } }));
		expect(sent.filter((command) => (command.payload as { key?: string }).key === "Backspace")).toHaveLength(2);
	});

	it("sends Backspace and Enter as keys, and a pasted line break as Enter", () => {
		render();
		act(() => field().props.onKeyPress({ nativeEvent: { key: "Backspace" } }));
		act(() => field().props.onKeyPress({ nativeEvent: { key: "a" } }));
		act(() => field().props.onSubmitEditing());
		act(() => field().props.onChangeText("a\nb"));
		expect(sent).toEqual([
			...key("Backspace"),
			...key("Enter"),
			{ type: "input", payload: { kind: "text", value: "a" } },
			...key("Enter"),
			{ type: "input", payload: { kind: "text", value: "b" } },
		]);
		expect(field().props.submitBehavior).toBe("submit");
	});

	// An older desktop rejects text over 16 KiB whole, and the input is already
	// cleared: a long paste must go in pieces, never splitting a character.
	it("sends a long paste in chunks the host takes, with no character split", () => {
		render();
		const paste = "a".repeat(TEXT_CHUNK - 1) + "😀" + "b".repeat(17_000);
		act(() => field().props.onChangeText(paste));
		const values = sent.map((command) => (command.payload as { value: string }).value);
		expect(values.join("")).toBe(paste);
		expect(values.length).toBeGreaterThan(1);
		for (const value of values) {
			expect(value.length).toBeLessThanOrEqual(TEXT_CHUNK);
			expect(/^[\uDC00-\uDFFF]/.test(value)).toBe(false);
		}
	});

	// Review of #10082: Android's back hides the keyboard but leaves the input
	// focused, so no blur came, and the Keyboard button stayed dead.
	it("says it's closed when the keyboard is hidden without a blur", () => {
		keyboard.visible = false;
		render();
		expect(closed).toBe(0);
		keyboard.visible = true;
		act(() => screen!.update(<PageKeyboardFallback send={(command) => sent.push(command)} onClose={() => { closed++; }} />));
		expect(closed).toBe(0);
		keyboard.visible = false;
		act(() => screen!.update(<PageKeyboardFallback send={(command) => sent.push(command)} onClose={() => { closed++; }} />));
		expect(closed).toBe(1);
	});

	it("puts the keyboard away with Done, and says so when it goes", () => {
		render();
		const done = screen!.root.findAll((node) => (node.type as unknown) === "Button")[0]!;
		expect(done.props.title).toBe("Done");
		act(() => done.props.onPress());
		expect(handle.blur).toHaveBeenCalled();
		act(() => field().props.onBlur());
		expect(closed).toBe(1);
	});
});
