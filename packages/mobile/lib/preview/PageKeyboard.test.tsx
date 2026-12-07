import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserCommand, BrowserControl, FocusedEditable } from "../browserTransport";

const mounts = vi.hoisted(() => ({ count: 0 }));

const renders = vi.hoisted(() => ({ values: [] as Array<{ label?: string; value?: string }> }));
const keyboard = vi.hoisted(() => ({ visible: true }));
const handle = vi.hoisted(() => ({ focus: vi.fn(), blur: vi.fn() }));

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	const TextInput = React.forwardRef((props: { accessibilityLabel?: string; value?: string }, ref) => {
		renders.values.push({ label: props.accessibilityLabel, value: props.value });
		React.useImperativeHandle(ref, () => handle);
		React.useEffect(() => { mounts.count++; }, []);
		return React.createElement("TextInput", props);
	});
	return { Platform: { OS: "ios" }, StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 }, Text: host("Text"), TextInput, View: host("View") };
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

import { PageKeyboard } from "./PageKeyboard";
import { PageTyping } from "./pageTyping";

let screen: ReactTestRenderer;
let sent: BrowserCommand[];
let typing: PageTyping;

const notices: string[] = [];
function render(focused: FocusedEditable, control: BrowserControl = "human", openRequest = 0) {
	const element = <PageKeyboard typing={typing} focused={focused} control={control} connection={1} openRequest={openRequest} onNotice={(text) => notices.push(text)} />;
	act(() => { if (screen) screen.update(element); else screen = create(element); });
}
const field = () => screen.root.findAll((node) => (node.type as unknown) === "TextInput")[0];

function setup() {
	sent = [];
	typing = new PageTyping((command) => sent.push(command));
	screen = undefined as unknown as ReactTestRenderer;
}

afterEach(() => {
	act(() => screen?.unmount());
	vi.restoreAllMocks();
});

describe("PageKeyboard", () => {
	it("password field uses secure entry and redacts logs", () => {
		setup();
		const logged: unknown[] = [];
		for (const method of ["log", "info", "warn", "error", "debug"] as const) {
			vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { logged.push(...args); });
		}
		render({ kind: "password" });
		const input = field()!;
		expect(input.props).toMatchObject({
			secureTextEntry: true,
			autoCorrect: false,
			spellCheck: false,
			autoComplete: "off",
			autoCapitalize: "none",
			// A one-time code, so iOS never offers to save the page's password to
			// the person's Keychain (found live on the sign-in sheet, #8967).
			textContentType: "oneTimeCode",
			importantForAutofill: "no",
			// The page may be the desktop's or a Cloud sandbox's: the label names neither.
			accessibilityLabel: "The page's password field",
		});

		act(() => input.props.onChangeText("s3cret-pass"));
		act(() => input.props.onSubmitEditing());

		// The value reaches the page, and nowhere else: no log, no label.
		expect(sent).toContainEqual({ type: "input", payload: { kind: "text", value: "s3cret-pass" } });
		expect(JSON.stringify(logged)).not.toContain("s3cret");
		const labels = screen.root.findAll((node) => typeof node.props.accessibilityLabel === "string" || (node.type as unknown) === "Text");
		expect(JSON.stringify(labels.map((node) => [node.props.accessibilityLabel, node.props.children]))).not.toContain("s3cret");
	});

	it("opens for a field the person controls and closes when the agent acts", () => {
		setup();
		render({ kind: "search", value: "" });
		expect(field()?.props).toMatchObject({ keyboardType: "web-search", returnKeyType: "search", secureTextEntry: false });

		render({ kind: "search", value: "" }, "agent");
		expect(field()).toBeUndefined();
		render(null);
		expect(field()).toBeUndefined();
	});

	it("starts from the page's value and types only the change", () => {
		setup();
		render({ kind: "text", value: "draft" });
		expect(field()!.props.value).toBe("draft");
		act(() => field()!.props.onChangeText("draft!"));
		// The page's caret goes to the end first, wherever a tap left it.
		expect(sent.at(0)).toMatchObject({ type: "input", payload: { kind: "key", key: "End" } });
		expect(sent.filter((command) => (command.payload as { kind: string }).kind === "text")).toEqual([{ type: "input", payload: { kind: "text", value: "!" } }]);
	});

	it("sends Backspace from an empty field, where the page may still hold text", () => {
		setup();
		render({ kind: "text" });
		act(() => field()!.props.onKeyPress({ nativeEvent: { key: "Backspace" } }));
		expect(sent.map((command) => (command.payload as { phase?: string; key?: string }).key)).toEqual(["End", "End", "Backspace", "Backspace"]);
	});

	it("puts the keyboard away on Done", () => {
		setup();
		render({ kind: "text", value: "" });
		const done = screen.root.findAll((node) => (node.type as unknown) === "Button")[0]!;
		act(() => done.props.onPress());
		expect(field()).toBeUndefined();
	});

	// iOS keeps a focused field's keyboard as it was: a text field that turns
	// into a password field must be a new field, or the password is typed with
	// suggestions and learning on.
	it("gives a field of another kind a new input, so its keyboard changes", () => {
		setup();
		render({ kind: "text", value: "" });
		render({ kind: "text", value: "a" });
		const before = mounts.count;
		render({ kind: "password" });
		expect(mounts.count).toBe(before + 1);
		expect(field()!.props).toMatchObject({ secureTextEntry: true, autoCorrect: false });
	});

	// Found on Android: the keyboard took the remounted input's first value as
	// its buffer, and the next keystroke typed the password into the search box.
	it("never shows one field's text, a password's least of all, in the next field's input", () => {
		setup();
		render({ kind: "password", field: "t1:1:1" });
		act(() => field()!.props.onChangeText("hunter2"));
		renders.values.length = 0;
		render({ kind: "search", value: "", field: "t1:1:2" });
		const searchRenders = renders.values.filter((entry) => entry.label?.includes("search"));
		expect(searchRenders.length).toBeGreaterThan(0);
		for (const entry of searchRenders) expect(entry.value).toBe("");
		act(() => field()!.props.onChangeText("cats"));
		expect(sent.at(-1)).toEqual({ type: "input", payload: { kind: "text", value: "cats" } });
		expect(JSON.stringify(sent)).not.toContain("hunter2cats");
	});

	// Found in review: the iOS keyboard showed white whatever the theme.
	it("gives the page's keyboard the app's theme", () => {
		setup();
		render({ kind: "text", value: "" });
		expect(field()!.props.keyboardAppearance).toBe("dark");
	});

	// Found in review: with the desktop in use, the phone kept a keyboard open
	// whose every key was refused, and said nothing.
	// Found on a Pixel in review: a bar saying so stayed pinned over the
	// browser toolbar, with no keyboard under it, until Done.
	it("says who has the page in a passing notice, with no keyboard and no bar left behind", () => {
		setup();
		notices.length = 0;
		render({ kind: "text", value: "" }, "desktop");
		expect(field()).toBeUndefined();
		expect(screen.root.findAll((node) => (node.type as unknown) === "KeyboardStickyView")).toHaveLength(0);
		expect(notices).toEqual(["The desktop is using this page."]);
		// Said once, not on every render.
		render({ kind: "text", value: "x" }, "desktop");
		expect(notices).toHaveLength(1);
		render({ kind: "text", value: "" }, "agent");
		expect(notices).toEqual(["The desktop is using this page.", "The agent is using this page."]);
		render({ kind: "text", value: "" }, "human");
		expect(field()).toBeDefined();
	});

	it("shows the typing bar only while the keyboard is up", () => {
		setup();
		keyboard.visible = false;
		render({ kind: "text", value: "" });
		const bar = () => screen.root.findAll((node) => (node.type as unknown) === "KeyboardStickyView");
		// The field stays, so a tap on the page's field opens the keyboard again.
		expect(field()).toBeDefined();
		expect(bar()).toHaveLength(0);
		keyboard.visible = true;
		render({ kind: "text", value: "" });
		expect(bar()).toHaveLength(1);
	});

	// Ronish's device test of #8942 (3/3 on Android): Back or a swipe hid the
	// keyboard but left the hidden input focused, so tapping the page field
	// again focused nothing new and no keyboard came back.
	it("lets go of the input when the keyboard is hidden, so the next tap on a page field opens it again", () => {
		setup();
		keyboard.visible = true;
		render({ kind: "text", value: "" }, "human", 1);
		handle.focus.mockClear();
		handle.blur.mockClear();
		keyboard.visible = false;
		render({ kind: "text", value: "" }, "human", 1);
		expect(handle.blur).toHaveBeenCalledTimes(1);
		render({ kind: "text", value: "" }, "human", 2);
		expect(handle.focus).toHaveBeenCalledTimes(1);
		// A keyboard that was never up lets go of nothing.
		handle.blur.mockClear();
		render({ kind: "text", value: "" }, "human", 2);
		expect(handle.blur).not.toHaveBeenCalled();
		keyboard.visible = true;
	});
});
