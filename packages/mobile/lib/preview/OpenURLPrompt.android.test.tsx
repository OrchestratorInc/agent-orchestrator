import { createElement, type ReactNode } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, IS_REACT_NATIVE_TEST_ENVIRONMENT: true });

vi.mock("react-native", () => ({ StyleSheet: { create: (styles: unknown) => styles } }));
vi.mock("@expo/ui/jetpack-compose", async () => {
	const { useTestNativeState } = await import("../nativeFormTestDoubles");
	const host = (name: string) => ({ children, ...props }: { children?: ReactNode }) => createElement(name, props, children);
	const withSlots = (name: string, slots: string[]) => Object.assign(host(name), Object.fromEntries(slots.map((slot) => [slot, host(`${name}.${slot}`)])));
	return {
		AlertDialog: withSlots("AlertDialog", ["Title", "Text", "ConfirmButton", "DismissButton"]),
		Host: host("Host"),
		Text: host("Text"),
		TextButton: host("TextButton"),
		TextField: withSlots("TextField", ["Label", "Placeholder", "SupportingText"]),
		useNativeState: useTestNativeState,
	};
});
vi.mock("../tokens", () => ({ font: { regular: "r", medium: "m" } }));
vi.mock("../ThemeProvider", () => ({ useTheme: () => ({}), useThemeState: () => ({ scheme: "dark" }) }));

import { OpenURLPrompt } from "./OpenURLPrompt.android";

let screen: ReactTestRenderer | undefined;
afterEach(() => { act(() => screen?.unmount()); screen = undefined; });
const all = (type: string): ReactTestInstance[] => screen!.root.findAll((node) => (node.type as unknown) === type);

describe("OpenURLPrompt on Android", () => {
	it("starts on the page's address, all of it selected, and opens it", () => {
		const calls: string[] = [];
		act(() => { screen = create(<OpenURLPrompt visible defaultValue="https://www.facebook.com/" onDismiss={() => calls.push("dismiss")} onSubmit={(url) => calls.push(`open ${url}`)} />); });
		const field = all("TextField")[0]!;
		expect(field.props.value.get()).toBe("https://www.facebook.com/");
		expect(field.props.selection.get()).toEqual({ start: 0, end: "https://www.facebook.com/".length });
		const supporting = all("TextField.SupportingText")[0]!.findByType("Text" as never).props.children;
		expect(supporting).toBe("Opens in the page you're viewing.");
		const open = all("TextButton")[0]!;
		expect(open.props.enabled).toBe(true);
		act(() => open.props.onClick());
		expect(calls).toEqual(["dismiss", "open https://www.facebook.com/"]);
	});

	it("starts empty on a blank page, with Open off until something is typed", () => {
		act(() => { screen = create(<OpenURLPrompt visible onDismiss={() => {}} onSubmit={() => {}} />); });
		expect(all("TextField")[0]!.props.value.get()).toBe("");
		expect(all("TextButton")[0]!.props.enabled).toBe(false);
		act(() => all("TextField")[0]!.props.onValueChange("example.com"));
		expect(all("TextButton")[0]!.props.enabled).toBe(true);
	});
});
