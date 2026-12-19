import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, style, ...props }: { children?: unknown; style?: unknown }) =>
		React.createElement(name, { ...props, style: typeof style === "function" ? style({ pressed: false }) : style }, children as React.ReactNode);
	return { Pressable: host("Pressable"), Text: host("Text"), TextInput: host("TextInput"), View: host("View"), StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 } };
});
vi.mock("react-native-keyboard-controller", () => ({ useKeyboardState: (select: (state: { isVisible: boolean }) => unknown) => select({ isVisible: true }) }));
vi.mock("../AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("../pressFeedback", () => ({ usePressFeedback: () => ({ pressed: {}, android_ripple: undefined }) }));
vi.mock("../textSelection", () => ({ textSelectionColors: () => ({}) }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#000000" });
	return { useTheme: () => theme, useThemedStyles: (make: (t: object) => object) => make(theme) };
});

import { PreviewCommentDock } from "./PreviewCommentDock";

let renderer: ReactTestRenderer | undefined;
beforeEach(() => vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true));
afterEach(() => {
	act(() => renderer?.unmount());
	renderer = undefined;
	vi.unstubAllGlobals();
});

const input = () => renderer!.root.find((node) => (node.type as unknown) === "TextInput");
const button = (label: string) => renderer!.root.findAll((node) => (node.type as unknown) === "Pressable" && node.props.accessibilityLabel === label)[0];
async function open(props: Partial<Parameters<typeof PreviewCommentDock>[0]> = {}) {
	const handlers = { onSave: vi.fn(), onDelete: vi.fn(), onClose: vi.fn() };
	await act(async () => { renderer = create(<PreviewCommentDock label="Button · “Save”" initialText="" editing={false} bottomInset={34} {...handlers} {...props} />); });
	return handlers;
}
const type = (text: string) => act(async () => input().props.onChangeText(text));

it("saves the trimmed comment, and only once there is one", async () => {
	const { onSave } = await open();
	expect(button("Add comment").props.disabled).toBe(true);
	await type("  Make it green ");
	await act(async () => button("Add comment").props.onPress());
	expect(onSave).toHaveBeenCalledWith("Make it green");
});

it("keeps a comment over the byte limit whole and refuses to save it", async () => {
	const { onSave } = await open();
	await type("界".repeat(600));
	expect(input().props.value).toBe("界".repeat(600));
	expect(button("Add comment").props.disabled).toBe(true);
	await act(async () => button("Add comment").props.onPress());
	expect(onSave).not.toHaveBeenCalled();
	await type("界".repeat(466));
	expect(button("Add comment").props.disabled).toBe(false);
});

it("offers Delete only when editing a queued comment", async () => {
	await open();
	expect(button("Delete comment")).toBeUndefined();
	act(() => renderer?.unmount());
	const { onDelete } = await open({ editing: true, initialText: "Make it green" });
	expect(input().props.value).toBe("Make it green");
	await act(async () => button("Delete comment").props.onPress());
	expect(onDelete).toHaveBeenCalled();
});
