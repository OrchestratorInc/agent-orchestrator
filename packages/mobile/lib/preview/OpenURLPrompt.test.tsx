import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

const { theme } = vi.hoisted(() => ({ theme: { textPrimary: "ink", textSecondary: "gray", textTertiary: "dim", textFaint: "faint", bgElevated: "card", bgSubtle: "field", borderDefault: "edge" } }));

vi.mock("react-native", () => ({
	Modal: "Modal",
	Pressable: "Pressable",
	StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
	Text: "Text",
	TextInput: "TextInput",
	View: "View",
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardAvoidingView: "KeyboardAvoidingView" }));
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({ selectionColor: "sel" }) }));
vi.mock("../tokens", () => ({ font: { regular: "r", semibold: "s" }, type: { headline: { fontSize: 17 }, body: { fontSize: 17 }, footnote: { fontSize: 13 } } }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => theme, useThemedStyles: (factory: (value: typeof theme) => unknown) => factory(theme) }));

import { OpenURLPrompt } from "./OpenURLPrompt";

let screen: ReactTestRenderer | undefined;
afterEach(() => { act(() => screen?.unmount()); screen = undefined; });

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
		expect(byID("open-url-input").props).toMatchObject({ defaultValue: "https://www.facebook.com/", selectTextOnFocus: true, autoFocus: true, keyboardType: "url", clearButtonMode: "while-editing", returnKeyType: "go", selectionColor: "sel" });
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
});
