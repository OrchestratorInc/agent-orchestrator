import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const platform = vi.hoisted(() => ({ OS: "ios" }));
vi.mock("react-native", () => ({
	Platform: platform, Pressable: "Pressable", Text: "Text", TextInput: "TextInput", View: "View",
	StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
	useWindowDimensions: () => ({ width: 390, height: 844, scale: 3, fontScale: 1 }),
}));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardStickyView: "KeyboardStickyView", useKeyboardState: () => 0 }));
vi.mock("react-native-svg", () => ({ SvgXml: "SvgXml" }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 34, left: 0 }) }));
vi.mock("../chat/composer-glass", () => ({ ComposerGlass: "ComposerGlass", composerGlassSupported: false }));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("../haptics", () => ({ haptics: { success: vi.fn(), select: vi.fn() } }));
vi.mock("../pressFeedback", () => ({ usePressFeedback: () => ({ android_ripple: undefined, pressed: {} }) }));
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({}) }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#000000" });
	return { useTheme: () => theme, useThemedStyles: (make: (t: object) => object) => make(theme) };
});

import { SelectionComposer } from "./components";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.unstubAllGlobals();
});

it.each([["Add comment to review", "comment"], ["Send comment now", "send"]] as const)("%s takes what was typed, not the iOS inline prediction the field drops as it blurs", async (button, action) => {
	const onAction = vi.fn();
	const field = () => renderer!.root.findByType("TextInput" as never).props;
	const native = { isFocused: () => true, blur: () => setTimeout(() => act(() => { field().onChangeText("Is there a way for it "); field().onBlur(); }), 0) };
	await act(async () => { renderer = create(<SelectionComposer label="Lines 3-4" busy={false} onAction={onAction} onClose={vi.fn()} />, { createNodeMock: (element) => element.type === "TextInput" ? native : null }); });
	act(() => field().onChangeText("Is there a way for it to"));
	await act(async () => renderer!.root.findByProps({ accessibilityLabel: button }).props.onPress());
	await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
	expect(onAction).toHaveBeenCalledExactlyOnceWith(action, "Is there a way for it ");
});

it("edits a queued comment: saves instead of queueing, and can delete it", async () => {
	const onAction = vi.fn();
	const onDelete = vi.fn();
	const onClose = vi.fn();
	await act(async () => { renderer = create(<SelectionComposer label="Button" busy={false} initialText="Make it green" editing closeLabel="Close comment" onAction={onAction} onDelete={onDelete} onClose={onClose} />); });
	const find = (label: string) => renderer!.root.findByProps({ accessibilityLabel: label }).props;
	expect(renderer!.root.findAllByProps({ accessibilityLabel: "Add comment to review" })).toHaveLength(0);
	expect(renderer!.root.findAllByProps({ accessibilityLabel: "Clear selection" })).toHaveLength(0);
	await act(async () => find("Save comment").onPress());
	expect(onAction).toHaveBeenCalledExactlyOnceWith("comment", "Make it green");
	act(() => find("Delete comment").onPress());
	act(() => find("Close comment").onPress());
	expect(onDelete).toHaveBeenCalledOnce();
	expect(onClose).toHaveBeenCalledOnce();
});

it("has no delete button for a new comment", async () => {
	await act(async () => { renderer = create(<SelectionComposer label="Lines 3-4" busy={false} onAction={vi.fn()} onClose={vi.fn()} />); });
	expect(renderer!.root.findAllByProps({ accessibilityLabel: "Delete comment" })).toHaveLength(0);
});
