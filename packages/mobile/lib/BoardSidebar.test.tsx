import { createElement } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const fixtures = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return { Image: host("Image"), Modal: host("Modal"), Pressable: host("Pressable"), StyleSheet: { create: (styles: object) => styles, absoluteFill: {} }, Text: host("Text"), View: host("View"), useWindowDimensions: () => ({ width: 400, height: 800 }) };
});
vi.mock("react-native-gesture-handler", async () => {
	const React = await import("react");
	const pan = () => { const g: Record<string, unknown> = {}; for (const key of ["activeOffsetX", "failOffsetY", "onUpdate", "onEnd"]) g[key] = () => g; return g; };
	return { Gesture: { Pan: pan }, GestureDetector: ({ children }: { children?: React.ReactNode }) => children, GestureHandlerRootView: ({ children }: { children?: React.ReactNode }) => React.createElement("GestureRoot", {}, children) };
});
vi.mock("react-native-reanimated", async () => {
	const React = await import("react");
	return { default: { View: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("AnimatedView", props, children) }, Easing: { bezier: () => () => 0 }, interpolate: () => 0, runOnJS: (fn: unknown) => fn, useAnimatedStyle: () => ({}), useSharedValue: (value: unknown) => ({ value }), withTiming: (value: unknown) => value };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock("expo-router", () => ({ useRouter: () => ({ navigate: fixtures.navigate }) }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./haptics", () => ({ haptics: { select: () => {} } }));
vi.mock("./ThemeProvider", () => { const theme = new Proxy({}, { get: () => "#888" }); return { useTheme: () => theme, useThemedStyles: (make: (t: object) => object) => make(theme) }; });
vi.mock("./useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("../assets/icons/pull-request.png", () => ({ default: 1 }));

import { BoardSidebar } from "./BoardSidebar";

afterEach(() => { vi.useRealTimers(); fixtures.navigate.mockReset(); });

function render(props: { unread?: number; paired?: boolean; onClose?: () => void }) {
	let renderer!: ReactTestRenderer;
	act(() => { renderer = create(createElement(BoardSidebar, { visible: true, onClose: props.onClose ?? (() => {}), unread: props.unread, paired: props.paired })); });
	return renderer.root;
}
const rows = (root: ReturnType<typeof render>) => root.findAll((node) => (node.type as unknown) === "Pressable" && String(node.props.testID ?? "").startsWith("board-sidebar-") && node.props.testID !== "board-sidebar-scrim");

describe("BoardSidebar", () => {
	it("lists Pull requests, Notifications and Settings, badging the unread count", () => {
		const root = render({ unread: 3 });
		expect(rows(root).map((row) => row.props.accessibilityLabel)).toEqual(["Pull requests", "Notifications, 3 unread", "Settings"]);
	});

	// Pull requests and notifications come from a paired machine; Settings is where pairing starts.
	it("lists Settings alone before a machine is paired", () => {
		expect(rows(render({ paired: false })).map((row) => row.props.accessibilityLabel)).toEqual(["Settings"]);
	});

	// The page opens under the panel, which slides off it once the push has settled.
	it("opens a destination, then closes over it", () => {
		vi.useFakeTimers();
		const onClose = vi.fn();
		const root = render({ onClose });
		act(() => rows(root)[0].props.onPress());
		expect(fixtures.navigate).toHaveBeenCalledWith("/prs");
		expect(onClose).not.toHaveBeenCalled();
		act(() => { vi.runAllTimers(); });
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	it("closes from a tap on the dimmed board", () => {
		const onClose = vi.fn();
		const root = render({ onClose });
		act(() => root.findByProps({ testID: "board-sidebar-scrim" }).props.onPress());
		expect(onClose).toHaveBeenCalledTimes(1);
	});
});
