import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	theme: new Proxy({}, { get: (_target, key) => `#${String(key)}` }),
	tap: vi.fn(),
	select: vi.fn(),
}));

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		BackHandler: { addEventListener: () => ({ remove: () => {} }) },
		Keyboard: { addListener: () => ({ remove: () => {} }) },
		StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
		Pressable: ({ children, style, ...props }: { children?: React.ReactNode; style?: unknown }) =>
			React.createElement("Pressable", { ...props, style: typeof style === "function" ? style({ pressed: false }) : style }, children),
		Text: host("Text"),
		View: host("View"),
	};
});
// The overlay's buttons are gesture handler's: they hit-test natively, in the overlay's own window.
vi.mock("react-native-gesture-handler", async () => {
	const React = await import("react");
	return {
		Pressable: ({ children, style, ...props }: { children?: React.ReactNode; style?: unknown }) =>
			React.createElement("Pressable", { ...props, style: typeof style === "function" ? style({ pressed: false }) : style }, children),
	};
});
// Desktop's permission icons, drawn by name.
vi.mock("lucide-react-native/icons/hand", () => ({ default: "Hand" }));
vi.mock("lucide-react-native/icons/pencil-line", () => ({ default: "PencilLine" }));
vi.mock("lucide-react-native/icons/shield", () => ({ default: "Shield" }));
vi.mock("lucide-react-native/icons/shield-alert", () => ({ default: "ShieldAlert" }));
vi.mock("lucide-react-native/icons/shield-check", () => ({ default: "ShieldCheck" }));
vi.mock("lucide-react-native/icons/shield-x", () => ({ default: "ShieldX" }));
vi.mock("./ThemeProvider", () => ({ useTheme: () => fixtures.theme, useThemedStyles: (make: (theme: object) => object) => make(fixtures.theme) }));
vi.mock("./haptics", () => ({ haptics: { tap: fixtures.tap, select: fixtures.select } }));
vi.mock("./composer-overlay", async () => {
	const React = await import("react");
	return {
		COMPOSER_CONTROL_RISE: 37,
		ComposerOverlay: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("ComposerOverlay", props, children),
		OverlayHeading: (props: object) => React.createElement("OverlayHeading", props),
	};
});
vi.mock("./effort-slider-host", () => ({ useWarmAfterIdle: () => false }));
// The pill's corner, which the rows' corners follow.
vi.mock("./chat/composerStyles", () => ({ COMPOSER_RADIUS: 30 }));

import { permissionGridHeight, PermissionPicker, PermissionPickerButton, PermissionPickerHost, type PermissionChoice } from "./permission-picker";
import { createEffortSliderSwitch } from "./useEffortSlider";

const modes = (selected: string): PermissionChoice[] => [
	{ value: "accept-edits", label: "Accept edits", description: "Edits files without asking", look: "accept-edits" },
	{ value: "auto", label: "Auto-approve", description: "Asks only about risky actions", look: "auto" },
	{ value: "bypass-permissions", label: "Bypass permissions", description: "Never asks before acting", look: "bypass-permissions" },
].map((choice) => ({ ...choice, look: choice.look as PermissionChoice["look"], selected: choice.value === selected }));

let renderer: ReactTestRenderer | undefined;
beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); fixtures.tap.mockClear(); fixtures.select.mockClear(); });
afterEach(() => { act(() => renderer?.unmount()); renderer = undefined; vi.useRealTimers(); vi.unstubAllGlobals(); });

const hostType = (node: ReactTestInstance): string => (typeof node.type === "string" ? node.type : "");
const all = (type: string) => renderer!.root.findAll((node) => hostType(node) === type);
const texts = (node: ReactTestInstance) => node.findAll((child) => hostType(child) === "Text").map((child) => child.props.children);

describe("permission picker", () => {
	// Large buttons two to a row, headed as the effort slider is: the mode's
	// icon over its name, never asking in the warning colour, what each lets
	// the agent do read out as its hint.
	it("lays the modes out as a grid of buttons under a heading", () => {
		act(() => { renderer = create(<PermissionPicker choices={modes("auto")} onChoose={() => {}} />); });
		expect(all("OverlayHeading").map((heading) => heading.props)).toEqual([{ title: "Permissions", value: "Auto-approve" }]);
		const rows = renderer!.root.findAll((node) => hostType(node) === "View" && node.props.style?.flexDirection === "row");
		expect(rows.map((row) => row.findAll((node) => hostType(node) === "Pressable").length)).toEqual([2, 1]);
		const tiles = all("Pressable");
		expect(tiles.map((tile) => texts(tile))).toEqual([["Accept edits"], ["Auto-approve"], ["Bypass permissions"]]);
		expect(tiles.map((tile) => tile.props.accessibilityHint)).toEqual(["Edits files without asking", "Asks only about risky actions", "Never asks before acting"]);
		const icon = (tile: ReactTestInstance) => tile.findAll((node) => ["Hand", "PencilLine", "ShieldCheck", "ShieldAlert"].includes(hostType(node)))[0];
		expect(tiles.map((tile) => hostType(icon(tile)))).toEqual(["PencilLine", "ShieldCheck", "ShieldAlert"]);
		expect(tiles.map((tile) => icon(tile).props.color)).toEqual(["#textSecondary", "#textPrimary", "#amber"]);
		// The mode in force sits in a low wash, outlined, not ticked.
		expect(tiles.map((tile) => (tile.props.style as { backgroundColor?: string }[]).some((style) => style?.backgroundColor === "#accentTint"))).toEqual([false, true, false]);
		expect(tiles.map((tile) => tile.props.accessibilityState)).toEqual([{ checked: false, disabled: false }, { checked: true, disabled: false }, { checked: false, disabled: false }]);
	});

	// Centred on the composer's control row, where the thumb already is: a
	// taller grid reaches as far below that row as above it.
	it("sizes its grid by the rows it needs", () => {
		expect(permissionGridHeight(4)).toBe(permissionGridHeight(3));
		expect(permissionGridHeight(5)).toBeGreaterThan(permissionGridHeight(4));
		expect(permissionGridHeight(2)).toBeLessThan(permissionGridHeight(3));
	});

	// A screen narrower than the list must not push it past the composer.
	it("caps the list at the width the overlay leaves", () => {
		act(() => { renderer = create(<PermissionPicker choices={modes("auto")} onChoose={() => {}} />); });
		const list = renderer!.root.findAll((node) => hostType(node) === "View" && node.props.testID === "permission-picker")[0];
		// Stretched across what the overlay leaves rather than a fixed width.
		expect(list.props.style).toMatchObject({ alignSelf: "stretch" });
		expect(list.props.style.width).toBeUndefined();
	});

	it("names no mode on its button while the mode in force is unknown", () => {
		const slider = { isOpen: () => false, setOpen: () => {}, subscribe: () => () => {} } as never;
		const button = () => all("Pressable")[0].props.accessibilityLabel;
		act(() => { renderer = create(<PermissionPickerButton slider={slider} choices={modes("")} unknown disabled={false} testID="b" />); });
		expect(button()).toBe("Permissions");
		expect(all("Hand")).toHaveLength(0);
		act(() => { renderer!.update(<PermissionPickerButton slider={slider} choices={modes("auto")} disabled={false} testID="b" />); });
		expect(button()).toBe("Permissions, Auto-approve");
	});

	it("draws an agent's own tier, which maps to no mode, as asking", () => {
		act(() => { renderer = create(<PermissionPicker choices={[{ value: "plan", label: "Plan", selected: true }]} onChoose={() => {}} />); });
		expect(all("Hand")).toHaveLength(1);
	});

	// Don't Ask refuses what is not allowed: not Manual's hand, a mark of its own.
	it("draws Claude's Don't Ask with its own mark, not asking's hand", () => {
		act(() => { renderer = create(<PermissionPicker choices={[{ value: "default", label: "Manual", selected: false, look: "default" }, { value: "dontAsk", label: "Don't Ask", selected: true, refuses: true }]} onChoose={() => {}} />); });
		expect(all("Hand")).toHaveLength(1);
		expect(all("ShieldX")).toHaveLength(1);
	});

	it("chooses a mode, ticking only on a change, and never on the touch that opened it", () => {
		const onChoose = vi.fn();
		act(() => { renderer = create(<PermissionPicker choices={modes("auto")} onChoose={onChoose} />); });
		// The touch that opened it lifts over a tile: no pick.
		act(() => all("Pressable")[2].props.onPress());
		expect(onChoose).not.toHaveBeenCalled();
		act(() => { vi.advanceTimersByTime(300); });
		act(() => all("Pressable")[2].props.onPress());
		expect(onChoose).toHaveBeenLastCalledWith("bypass-permissions");
		expect(fixtures.select).toHaveBeenCalledOnce();
		act(() => all("Pressable")[1].props.onPress());
		expect(onChoose).toHaveBeenLastCalledWith("auto");
		expect(fixtures.select).toHaveBeenCalledOnce();
	});
});

describe("permission button", () => {
	it("shows the mode in force by its icon, and never asking in the warning colour", () => {
		const slider = createEffortSliderSwitch();
		act(() => { renderer = create(<PermissionPickerButton slider={slider} choices={modes("auto")} disabled={false} testID="perm" />); });
		expect(all("ShieldCheck")[0].props.color).toBe("#textSecondary");
		expect(all("Pressable")[0].props.accessibilityLabel).toBe("Permissions, Auto-approve");
		act(() => renderer!.update(<PermissionPickerButton slider={slider} choices={modes("bypass-permissions")} disabled={false} testID="perm" />));
		expect(all("ShieldAlert")[0].props.color).toBe("#amber");
	});

	// As the effort gauge: it toggles as the finger lands, once per touch.
	it("opens and closes its picker as a finger lands, putting anything else away first", () => {
		const slider = createEffortSliderSwitch();
		const onPress = vi.fn();
		act(() => { renderer = create(<PermissionPickerButton slider={slider} choices={modes("auto")} disabled={false} onPress={onPress} testID="perm" />); });
		const button = () => all("Pressable")[0];
		act(() => button().props.onPressIn());
		expect(slider.isOpen()).toBe(true);
		expect(onPress).toHaveBeenCalledOnce();
		expect(fixtures.tap).toHaveBeenCalledOnce();
		act(() => button().props.onPress());
		expect(slider.isOpen()).toBe(true);
		expect(button().props.accessibilityState).toEqual({ expanded: true, disabled: false });
		// A screen reader's activation, with no touch before it.
		act(() => button().props.onPress());
		expect(slider.isOpen()).toBe(false);
	});

	// A finger sliding off and back on fires onPressIn again.
	it("toggles once per touch, even when the finger slides off and back on", () => {
		const slider = createEffortSliderSwitch();
		act(() => { renderer = create(<PermissionPickerButton slider={slider} choices={modes("auto")} disabled={false} testID="perm" />); });
		const button = () => all("Pressable")[0];
		act(() => button().props.onPressIn());
		act(() => button().props.onPressIn());
		expect(slider.isOpen()).toBe(true);
	});

	// A touch let go outside the button gets no onPress to clear it.
	it("still answers a screen reader after a touch released outside", () => {
		const slider = createEffortSliderSwitch();
		act(() => { renderer = create(<PermissionPickerButton slider={slider} choices={modes("auto")} disabled={false} testID="perm" />); });
		const button = () => all("Pressable")[0];
		act(() => button().props.onPressIn());
		act(() => { button().props.onTouchEnd(); vi.runAllTimers(); });
		act(() => button().props.onPress());
		expect(slider.isOpen()).toBe(false);
	});
});

describe("permission picker host", () => {
	it("shows the picker while open, closes it on a pick, and has no timeout", () => {
		const slider = createEffortSliderSwitch();
		const onChoose = vi.fn();
		act(() => { renderer = create(<PermissionPickerHost slider={slider} choices={modes("auto")} busy={false} onChoose={onChoose} />); });
		expect(all("ComposerOverlay")).toHaveLength(0);
		act(() => slider.setOpen(true));
		// Over the keyboard, closing on a tap anywhere else.
		expect(all("ComposerOverlay")[0].props).toMatchObject({ visible: true, fill: true, overKeyboard: true });
		act(() => { vi.advanceTimersByTime(60_000); });
		expect(slider.isOpen()).toBe(true);
		act(() => all("Pressable")[0].props.onPress());
		expect(onChoose).toHaveBeenCalledWith("accept-edits");
		expect(slider.isOpen()).toBe(false);
	});

	it("closes the composer's switch when the host goes away", () => {
		const slider = createEffortSliderSwitch();
		slider.setBottom(120);
		act(() => { renderer = create(<PermissionPickerHost slider={slider} choices={modes("auto")} busy={false} onChoose={() => {}} />); });
		act(() => slider.setOpen(true));
		act(() => renderer!.update(<></>));
		expect(slider.isOpen()).toBe(false);
	});
});
