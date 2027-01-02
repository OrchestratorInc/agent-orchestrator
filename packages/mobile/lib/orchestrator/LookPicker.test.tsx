import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Pressable: "Pressable", Text: "Text", View: "View", StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 }, Platform: { OS: "ios" } }));
vi.mock("react-native-svg", () => ({ default: "Svg", G: "G", Path: "Path", Rect: "Rect", Ellipse: "Ellipse", Circle: "Circle" }));
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => true }));
vi.mock("../haptics", () => ({ haptics: { select: vi.fn() } }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888888" });
	return { useTheme: () => theme, useThemeState: () => ({ theme, scheme: "dark" }), useThemedStyles: (make: (t: unknown) => unknown) => make(theme) };
});

import { LookPicker } from "./LookPicker";

function render(element: React.ReactElement): ReactTestRenderer {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(element); });
	return renderer;
}

describe("LookPicker", () => {
	it("offers every character and colour, the current ones checked, and changes one at a time", () => {
		const onChange = vi.fn();
		const tree = render(<LookPicker color="teal" character="drummer" onChange={onChange} />);
		const radios = tree.root.findAll((node) => node.props.accessibilityRole === "radio" && typeof node.type === "string");
		expect(radios).toHaveLength(18);
		expect(tree.root.findByProps({ testID: "look-character-drummer" }).props.accessibilityState.checked).toBe(true);
		expect(tree.root.findByProps({ testID: "look-color-teal" }).props.accessibilityState.checked).toBe(true);
		act(() => tree.root.findByProps({ testID: "look-color-pink" }).props.onPress());
		expect(onChange).toHaveBeenLastCalledWith({ color: "pink", character: "drummer" });
		act(() => tree.root.findByProps({ testID: "look-character-crash" }).props.onPress());
		expect(onChange).toHaveBeenLastCalledWith({ color: "teal", character: "crash" });
		act(() => tree.root.findByProps({ testID: "look-character-drummer" }).props.onPress());
		expect(onChange).toHaveBeenCalledTimes(2);
	});
});
