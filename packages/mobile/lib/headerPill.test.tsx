import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ platform: "android" as "android" | "ios", width: 400, router: { canGoBack: (): boolean => true, back: () => {}, replace: () => {} }, navigation: { setOptions: vi.fn() } }));

vi.mock("react-native", () => ({
	Platform: { get OS() { return fixtures.platform; } },
	StyleSheet: { create: (styles: object) => styles },
	Pressable: "Pressable",
	Text: "Text",
	useWindowDimensions: () => ({ width: fixtures.width, height: 800 }),
	View: "View",
}));
vi.mock("expo-router", () => ({ useRouter: () => fixtures.router, useNavigation: () => fixtures.navigation }));
vi.mock("expo-router/react-navigation", () => ({ useHeaderHeight: () => 80 }));
vi.mock("./frost", () => ({ BAR_SEAM: 16 }));
vi.mock("./headerEdge", () => ({ HeaderEdge: "HeaderEdge" }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./cupertinoChevron", () => ({ CupertinoChevron: "CupertinoChevron" }));
vi.mock("./pressFeedback", () => ({ usePressFeedback: () => ({ android_ripple: undefined, pressed: {} }) }));
vi.mock("./ThemeProvider", () => {
	const theme = { bgSurface: "#surface", borderDefault: "#border", textPrimary: "#text", textTertiary: "#tertiary" };
	return { useTheme: () => theme, useThemedStyles: (make: (t: typeof theme) => object) => make(theme) };
});

import { HEADER_PILL_SIZE, HeaderPillButton, PillHeaderRight, pillBackOptions, pillHeaderOptions, pillScreenLayout } from "./headerPill";
import { usePillHeaderInset } from "./pillHeaderInset";

let renderer: ReactTestRenderer | undefined;

afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	fixtures.platform = "android";
	fixtures.width = 400;
});

describe("pillBackOptions", () => {
	// An empty leading slot let native-stack draw the system's arrow beside the pill.
	it("puts the way back on a pill of its own on Android, and centres the title", () => {
		const back = vi.fn();
		fixtures.router = { canGoBack: () => true, back, replace: () => {} };
		const options = pillBackOptions();
		expect(options).toMatchObject({ headerBackVisible: false, headerTitleAlign: "center" });
		act(() => { renderer = create(options.headerLeft!({ canGoBack: true }) as React.ReactElement); });
		const button = renderer!.root.findByType("Pressable" as never);
		expect(button.props).toMatchObject({ testID: "header-back", accessibilityLabel: "Back" });
		act(() => button.props.onPress());
		expect(back).toHaveBeenCalledOnce();
	});

	// A chat opened cold from a notification has no page under it.
	it("still leads to the board with no history", () => {
		const replace = vi.fn();
		fixtures.router = { canGoBack: () => false, back: () => {}, replace };
		act(() => { renderer = create(pillBackOptions().headerLeft!({}) as React.ReactElement); });
		act(() => renderer!.root.findByType("Pressable" as never).props.onPress());
		expect(replace).toHaveBeenCalledOnce();
	});

	it("leaves iOS its system back button", () => {
		fixtures.platform = "ios";
		expect(pillBackOptions()).toEqual({});
	});
});

describe("pillHeaderOptions", () => {
	it("sets the page's title bare in the middle of the bar, on Android", () => {
		const options = pillHeaderOptions();
		expect(options).toMatchObject({ headerBackVisible: false, headerTitleAlign: "center" });
		// Clear, so the page scrolls up under it.
		expect(options).toMatchObject({ headerTransparent: true, headerStyle: { backgroundColor: "transparent" } });
		const Title = options.headerTitle as (props: { children: string }) => React.ReactElement;
		act(() => { renderer = create(<Title>Settings</Title>); });
		const title = renderer!.root.findByType("Text" as never);
		expect(title.props).toMatchObject({ children: "Settings", accessibilityRole: "header", numberOfLines: 1 });
	});

	// Any wider and the back button alone would push the title off centre.
	it.each([280, 400, 840])("leaves a %idp bar the same room for a button at both ends", (width) => {
		fixtures.width = width;
		const Title = pillHeaderOptions().headerTitle as (props: { children: string }) => React.ReactElement;
		act(() => { renderer = create(<Title>Settings</Title>); });
		const { maxWidth } = Object.assign({}, ...renderer!.root.findByType("Text" as never).props.style);
		expect((width - maxWidth) / 2).toBeGreaterThanOrEqual(HEADER_PILL_SIZE + 16);
		expect(maxWidth).toBeGreaterThan(100);
	});

	it("leaves iOS its system bar", () => {
		fixtures.platform = "ios";
		expect(pillHeaderOptions()).toEqual({});
	});
});

describe("pillScreenLayout", () => {
	// pillScreenLayout is fixed at import, on Android (the mocked platform).
	it("blurs the page under the bar and a short seam, and tells the page the bar's height", () => {
		let inset = -1;
		function Page() {
			inset = usePillHeaderInset();
			return null;
		}
		act(() => { renderer = create(pillScreenLayout!({ children: <Page /> })); });
		expect(inset).toBe(80);
		const edge = renderer!.root.findByType("HeaderEdge" as never);
		expect(edge.props).toMatchObject({ barHeight: 80, tail: 16 });
		expect(edge.findAllByType(Page)).toHaveLength(1);
	});
});

describe("PillHeaderRight", () => {
	it("sets the page's trailing action as the bar's headerRight, and takes it back on the way out", () => {
		fixtures.navigation.setOptions.mockClear();
		const pill = <HeaderPillButton icon="delete" label="Clear all" onPress={() => {}} />;
		act(() => { renderer = create(<PillHeaderRight>{pill}</PillHeaderRight>); });
		const [[first]] = fixtures.navigation.setOptions.mock.calls as [[{ headerRight?: () => unknown }]];
		expect(first.headerRight?.()).toBe(pill);
		act(() => renderer!.unmount());
		renderer = undefined;
		expect(fixtures.navigation.setOptions).toHaveBeenLastCalledWith({ headerRight: undefined });
	});

	it("leaves the slot empty with no action", () => {
		fixtures.navigation.setOptions.mockClear();
		act(() => { renderer = create(<PillHeaderRight>{null}</PillHeaderRight>); });
		expect(fixtures.navigation.setOptions).toHaveBeenCalledWith({ headerRight: undefined });
	});
});

describe("HeaderPillButton", () => {
	it("dims only its glyph and holds its press while disabled, and says so", () => {
		act(() => { renderer = create(<HeaderPillButton icon="checkmark" label="Save" disabled onPress={() => {}} />); });
		const button = renderer!.root.findByType("Pressable" as never);
		expect(button.props.disabled).toBe(true);
		expect(button.props.accessibilityState).toEqual({ disabled: true });
		// The surface stays solid, so rows scrolling under the bar don't show through.
		const style = (button.props.style as (state: { pressed: boolean }) => unknown[])({ pressed: false }).flat();
		expect(style.some((entry) => entry && typeof entry === "object" && "opacity" in entry)).toBe(false);
		expect(renderer!.root.findByType("AppSymbol" as never).props.color).toBe("#tertiary");
	});
});
