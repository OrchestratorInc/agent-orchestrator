import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({ show: vi.fn(), press: vi.fn() }));

vi.mock("react-native", async () => {
	const React = await import("react");
	return {
		Platform: { OS: "ios" },
		Pressable: ({ children, style, ...props }: { children?: React.ReactNode; style?: unknown }) =>
			React.createElement("Pressable", { ...props, style: typeof style === "function" ? style({ pressed: false }) : style }, children),
		StyleSheet: { create: (styles: unknown) => styles },
		View: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("View", props, children),
		useWindowDimensions: () => ({ width: 390, height: 844 }),
	};
});
vi.mock("@expo/ui/community/menu", async () => {
	const React = await import("react");
	return {
		MenuView: ({ children, ref, ...props }: { children?: React.ReactNode; ref?: React.Ref<{ show(): void }> }) => {
			React.useImperativeHandle(ref, () => ({ show: fixtures.show }));
			return React.createElement("MenuView", props, children);
		},
	};
});
vi.mock("../pressFeedback", () => ({ usePressFeedback: () => ({ android_ripple: undefined, pressed: undefined }) }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({ textPrimary: "#textPrimary", textSecondary: "#textSecondary" }), useThemeState: () => ({ scheme: "dark" }) }));
vi.mock("../haptics", () => ({ haptics: { press: fixtures.press } }));
vi.mock("./fileIcons", () => ({ fileIcon: (name: string) => `drawable:${name}` }));
vi.mock("../LayoutMetricsProvider", () => ({ useContentWidth: () => 390 }));

import { FileRowMenu } from "./FileRowMenu";
import { FileRowMenu as AndroidFileRowMenu } from "./FileRowMenu.android";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
	fixtures.show.mockClear();
	fixtures.press.mockClear();
});

afterEach(async () => {
	if (renderer) await act(async () => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

const props = (onAction = vi.fn(), onPress = vi.fn()) => ({
	actions: ["openDiff", "openFile", "copyPath", "share"] as const,
	onAction,
	onPress,
	accessibilityLabel: "auth.ts in src, modified",
	accessibilityHint: "Opens the diff",
	style: { minHeight: 52 },
	children: null,
});

describe("FileRowMenu", () => {
	it("opens the iOS context menu on a long press and offers its actions to screen readers", async () => {
		const onAction = vi.fn();
		const onPress = vi.fn();
		await act(async () => { renderer = create(<FileRowMenu {...props(onAction, onPress)} />); });
		const menu = renderer!.root.findByType("MenuView" as never);
		expect(menu.props.shouldOpenOnLongPress).toBe(true);
		expect(menu.props.actions.map((action: { title: string }) => action.title)).toEqual(["Open diff", "Open file", "Copy path", "Share"]);
		act(() => menu.props.onPressAction({ nativeEvent: { event: "copyPath" } }));
		expect(onAction).toHaveBeenCalledWith("copyPath");
		const row = renderer!.root.findByType("Pressable" as never);
		expect(row.props.accessibilityRole).toBe("button");
		expect(row.props.accessibilityActions.map((action: { label: string }) => action.label)).toEqual(["Open diff", "Open file", "Copy path", "Share"]);
		act(() => row.props.onAccessibilityAction({ nativeEvent: { actionName: "share" } }));
		expect(onAction).toHaveBeenLastCalledWith("share");
		act(() => row.props.onPress());
		expect(onPress).toHaveBeenCalledOnce();
	});

	it("mounts Android's menu under the finger on a long press, and removes it once it closes", async () => {
		vi.useFakeTimers();
		vi.stubGlobal("requestAnimationFrame", (callback: () => void) => { callback(); return 0; });
		vi.stubGlobal("cancelAnimationFrame", () => undefined);
		const onAction = vi.fn();
		const createNodeMock = ({ type }: React.ReactElement) => type === "View"
			? { measure: (done: (...frame: number[]) => void) => done(0, 0, 390, 60, 20, 300) }
			: null;
		await act(async () => { renderer = create(<AndroidFileRowMenu {...props(onAction)} />, { createNodeMock }); });
		const menus = () => renderer!.root.findAllByType("MenuView" as never);
		// None under a resting row: each one mounted slows the whole list's scrolling.
		expect(menus()).toHaveLength(0);
		const row = renderer!.root.findByType("Pressable" as never);
		act(() => row.props.onPressIn({ nativeEvent: { pageX: 140, pageY: 330, locationX: 5, locationY: 7 } }));
		act(() => row.props.onLongPress());
		expect(fixtures.show).toHaveBeenCalledOnce();
		expect(fixtures.press).toHaveBeenCalledOnce();
		expect(menus()[0].props.style).toEqual(expect.arrayContaining([{ left: 120, top: 30 }]));
		act(() => menus()[0].props.onPressAction({ nativeEvent: { event: "share" } }));
		expect(onAction).toHaveBeenCalledWith("share");
		act(() => menus()[0].props.onCloseMenu());
		expect(menus()).toHaveLength(1);
		act(() => { vi.advanceTimersByTime(400); });
		expect(menus()).toHaveLength(0);
		vi.useRealTimers();
	});
});
