import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

const { setSelection } = vi.hoisted(() => ({ setSelection: vi.fn() }));
const { theme } = vi.hoisted(() => ({ theme: { textPrimary: "ink", textSecondary: "gray", textTertiary: "dim", textFaint: "faint", bgElevated: "card", bgSubtle: "field", borderDefault: "edge" } }));

vi.mock("react-native", async () => {
	const { createElement, forwardRef, useImperativeHandle } = await import("react");
	const TextInput = forwardRef((props: object, ref) => {
		useImperativeHandle(ref, () => ({ setSelection }));
		return createElement("TextInput", props);
	});
	return {
	TextInput,
	Modal: "Modal",
	Pressable: "Pressable",
	StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
	Text: "Text",
	View: "View",
	};
});
vi.mock("react-native-keyboard-controller", () => ({ KeyboardAvoidingView: "KeyboardAvoidingView" }));
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({ selectionColor: "sel" }) }));
vi.mock("../tokens", () => ({ font: { regular: "r", semibold: "s" }, type: { headline: { fontSize: 17 }, body: { fontSize: 17 }, footnote: { fontSize: 13 } } }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => theme, useThemedStyles: (factory: (value: typeof theme) => unknown) => factory(theme) }));

import { OpenURLPrompt } from "./OpenURLPrompt";

let screen: ReactTestRenderer | undefined;
afterEach(() => { act(() => screen?.unmount()); screen = undefined; setSelection.mockClear(); vi.useRealTimers(); });

function show(props: { visible?: boolean; defaultValue?: string } = {}) {
	const calls: string[] = [];
	act(() => {
		screen = create(<OpenURLPrompt visible={props.visible ?? true} defaultValue={props.defaultValue} onDismiss={() => calls.push("dismiss")} onSubmit={(url) => calls.push(`open ${url}`)} />);
	});
	return calls;
}
const byID = (id: string): ReactTestInstance => screen!.root.find((node) => node.props.testID === id && typeof node.type === "string");

describe("OpenURLPrompt on iOS", () => {
	it("starts on the page's address, all of it selected, in plain words", () => {
		show({ defaultValue: "https://www.facebook.com/" });
		expect(byID("open-url-input").props).toMatchObject({ defaultValue: "https://www.facebook.com/", autoFocus: true, keyboardType: "url", clearButtonMode: "while-editing", returnKeyType: "go", selectionColor: "sel" });
		const texts = screen!.root.findAll((node) => (node.type as unknown) === "Text").map((node) => node.props.children);
		expect(texts).toContain("Opens in the page you're viewing.");
	});

	it("opens what was typed, trimmed, after closing", () => {
		const calls = show({ defaultValue: "https://example.com/" });
		act(() => byID("open-url-input").props.onChangeText("  news.ycombinator.com "));
		act(() => byID("open-url-input").props.onSubmitEditing());
		expect(calls).toEqual(["dismiss", "open news.ycombinator.com"]);
	});

	it("opens the page's address unchanged, and nothing when the field is empty", () => {
		const calls = show({ defaultValue: "https://example.com/" });
		act(() => byID("open-url-open").props.onPress());
		expect(calls).toEqual(["dismiss", "open https://example.com/"]);
		calls.length = 0;
		act(() => byID("open-url-input").props.onChangeText("   "));
		expect(byID("open-url-open").props.disabled).toBe(true);
		act(() => byID("open-url-input").props.onSubmitEditing());
		expect(calls).toEqual([]);
	});

	it("keeps the address it opened on while the page moves underneath it", () => {
		vi.useFakeTimers();
		const calls = show({ defaultValue: "https://example.com/a" });
		// The agent navigates while the card is up: the field and Open stay on A.
		act(() => {
			screen!.update(<OpenURLPrompt visible defaultValue="https://example.com/b" onDismiss={() => calls.push("dismiss")} onSubmit={(url) => calls.push(`open ${url}`)} />);
		});
		expect(byID("open-url-input").props.defaultValue).toBe("https://example.com/a");
		act(() => byID("open-url-input").props.onFocus());
		act(() => { vi.runAllTimers(); });
		expect(setSelection).toHaveBeenCalledWith(0, "https://example.com/a".length);
		act(() => byID("open-url-open").props.onPress());
		expect(calls).toEqual(["dismiss", "open https://example.com/a"]);
	});

	it("starts empty on a blank page, and cancels without opening", () => {
		const calls = show();
		expect(byID("open-url-input").props.defaultValue).toBe("");
		expect(byID("open-url-open").props.disabled).toBe(true);
		act(() => byID("open-url-cancel").props.onPress());
		expect(calls).toEqual(["dismiss"]);
	});

	it("draws nothing while hidden", () => {
		show({ visible: false });
		expect(screen!.toJSON()).toBeNull();
	});

	it("selects the whole address once the field has focus, as iOS skips selectTextOnFocus on autoFocus", () => {
		vi.useFakeTimers();
		show({ defaultValue: "https://www.google.com/" });
		act(() => byID("open-url-input").props.onFocus());
		act(() => { vi.runAllTimers(); });
		expect(setSelection).toHaveBeenCalledWith(0, "https://www.google.com/".length);
	});

	// Review of #10348: after an edit, leaving the field and tapping it again
	// selected everything (selectTextOnFocus), and the next key wiped the edit.
	it("selects the address only on the first focus, never again", () => {
		vi.useFakeTimers();
		show({ defaultValue: "https://www.google.com/" });
		expect(byID("open-url-input").props.selectTextOnFocus).toBeUndefined();
		act(() => byID("open-url-input").props.onFocus());
		act(() => { vi.runAllTimers(); });
		expect(setSelection).toHaveBeenCalledTimes(1);
		act(() => byID("open-url-input").props.onFocus());
		act(() => { vi.runAllTimers(); });
		expect(setSelection).toHaveBeenCalledTimes(1);
	});

	it("leaves the selection alone once the person has edited the address", () => {
		vi.useFakeTimers();
		show({ defaultValue: "https://www.google.com/" });
		act(() => byID("open-url-input").props.onChangeText("https://www.google.com/x"));
		act(() => byID("open-url-input").props.onFocus());
		act(() => { vi.runAllTimers(); });
		expect(setSelection).not.toHaveBeenCalled();
	});
});
