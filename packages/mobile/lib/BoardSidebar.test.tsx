import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const fixtures = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return { BackHandler: { addEventListener: () => ({ remove: () => {} }) }, Image: host("Image"), Pressable: host("Pressable"), StyleSheet: { create: (styles: object) => styles, absoluteFill: {} }, Text: host("Text"), View: host("View"), useWindowDimensions: () => ({ width: 400, height: 800 }) };
});
vi.mock("react-native-gesture-handler", async () => {
	const React = await import("react");
	const pan = () => { const g: Record<string, unknown> = {}; for (const key of ["activeOffsetX", "failOffsetY", "onUpdate", "onEnd"]) g[key] = () => g; return g; };
	return { Gesture: { Pan: pan }, GestureDetector: ({ children }: { children?: React.ReactNode }) => children, GestureHandlerRootView: ({ children }: { children?: React.ReactNode }) => React.createElement("GestureRoot", {}, children) };
});
vi.mock("react-native-reanimated", async () => {
	const React = await import("react");
	return { default: { View: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("AnimatedView", props, children) }, Easing: { bezier: () => () => 0 }, interpolate: () => 0, runOnJS: (fn: unknown) => fn, useAnimatedStyle: () => ({}), useSharedValue: (value: unknown) => ({ value }), withTiming: (value: unknown, _config?: unknown, done?: (finished: boolean) => void) => { done?.(true); return value; } };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock("expo-router", () => ({ useRouter: () => ({ navigate: fixtures.navigate }) }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./haptics", () => ({ haptics: { select: () => {} } }));
vi.mock("./ThemeProvider", () => { const theme = new Proxy({}, { get: () => "#888" }); return { useTheme: () => theme, useThemedStyles: (make: (t: object) => object) => make(theme) }; });
vi.mock("./useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("../assets/icons/pull-request.png", () => ({ default: 1 }));
vi.mock("../assets/mascot.png", () => ({ default: 2 }));
vi.mock("./icons", () => ({ Feather: "Feather" }));

import { BoardSidebar, useBoardSidebar } from "./BoardSidebar";

afterEach(() => { vi.useRealTimers(); fixtures.navigate.mockReset(); });

/** Opens the sidebar from a page inside it, as the header's menu button does. */
let control: ReturnType<typeof useBoardSidebar>;
function Page() {
	control = useBoardSidebar();
	return createElement("Page");
}

function render(props: { unread?: number; paired?: boolean }) {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(createElement(BoardSidebar, { unread: props.unread, paired: props.paired, children: createElement(Page) })); });
	return renderer.root;
}
const rows = (root: ReturnType<typeof render>) => root.findAll((node) => (node.type as unknown) === "Pressable" && String(node.props.testID ?? "").startsWith("board-sidebar-") && node.props.testID !== "board-sidebar-scrim");
const scrims = (root: ReturnType<typeof render>) => root.findAll((node) => (node.type as unknown) === "Pressable" && node.props.testID === "board-sidebar-scrim");

describe("BoardSidebar", () => {
	it("is headed by the mascot and name, lists the pages, and keeps Settings at its foot", () => {
		const root = render({ unread: 3 });
		expect(root.findByProps({ accessibilityRole: "header" }).props.accessibilityLabel).toBe("Orchestrator");
		expect(rows(root).map((row) => row.props.accessibilityLabel)).toEqual(["Pull requests", "Artifacts", "Usage", "Notifications, 3 unread", "Settings"]);
	});

	// Pull requests and notifications come from a paired machine; Settings is where pairing starts.
	it("lists Settings alone before a machine is paired", () => {
		expect(rows(render({ paired: false })).map((row) => row.props.accessibilityLabel)).toEqual(["Settings"]);
	});

	// The board itself is pushed aside: a tap on it, once open, slides it home.
	it("opens from a page inside it, and closes from a tap on the pushed-aside board", () => {
		const root = render({});
		expect(scrims(root)).toHaveLength(0);
		expect(root.findByProps({ testID: "board-sidebar" }).props.pointerEvents).toBe("none");
		act(() => control.open());
		expect(root.findByProps({ testID: "board-sidebar" }).props.pointerEvents).toBe("auto");
		act(() => scrims(root)[0].props.onPress());
		expect(scrims(root)).toHaveLength(0);
	});

	// A destination opens over everything as the board slides home under it.
	it("opens a destination and slides the board home", () => {
		const root = render({});
		act(() => control.open());
		act(() => rows(root)[0].props.onPress());
		expect(fixtures.navigate).toHaveBeenCalledWith("/prs");
		expect(scrims(root)).toHaveLength(0);
	});
});
