import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

vi.mock("react-native", () => ({ Pressable: "Pressable", StyleSheet: { create: (styles: unknown) => styles }, Text: "Text", useWindowDimensions: () => ({ width: 402 }) }));
vi.mock("../tokens", () => ({ font: {}, fontScaleCap: { body: 1.3 }, type: { subheadline: {}, footnote: {} } }));
vi.mock("../ThemeProvider", () => ({ useThemedStyles: (factory: (value: object) => unknown) => factory({}) }));

import { BrowserHeaderTitle } from "./BrowserHeaderTitle";

let screen: ReactTestRenderer | undefined;
afterEach(() => { act(() => screen?.unmount()); screen = undefined; });

describe("BrowserHeaderTitle", () => {
	it("reads as a button that opens another address, title then site", () => {
		const onPress = vi.fn();
		act(() => { screen = create(<BrowserHeaderTitle title="Facebook – log in or sign up" address="facebook.com" actions={1} onPress={onPress} />); });
		const button = screen!.root.findByType("Pressable" as never);
		expect(button.props).toMatchObject({ accessibilityRole: "button", accessibilityLabel: "Facebook – log in or sign up, facebook.com", accessibilityHint: "Opens another address", disabled: false });
		expect(screen!.root.findAllByType("Text" as never).map((node) => node.props.children)).toEqual(["Facebook – log in or sign up", "facebook.com"]);
		act(() => button.props.onPress());
		expect(onPress).toHaveBeenCalledTimes(1);
	});

	it("is a plain header with one line when there's no site and nothing to open", () => {
		act(() => { screen = create(<BrowserHeaderTitle title="Browser" actions={1} />); });
		const root = screen!.root.findByType("Pressable" as never);
		expect(root.props).toMatchObject({ accessibilityRole: "header", accessibilityLabel: "Browser", disabled: true });
		expect(screen!.root.findAllByType("Text" as never)).toHaveLength(1);
	});
});
