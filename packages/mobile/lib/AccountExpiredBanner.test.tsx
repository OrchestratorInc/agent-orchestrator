import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	state: { kind: "signed-in" } as { kind: string; account?: { id: string; email: string }; waitingForBrowser?: true; message?: string },
	signIn: vi.fn(async (_options?: unknown) => null),
	cancel: vi.fn(async () => {}),
	tap: vi.fn(),
	os: "ios",
}));
vi.mock("react-native", () => ({
	Alert: { alert: vi.fn() },
	Platform: { get OS() { return fixtures.os; } },
	Pressable: "Pressable",
	StyleSheet: { create: (styles: object) => styles },
	Text: "Text",
	View: "View",
}));
vi.mock("./account", () => ({ useAccountState: () => fixtures.state, cancelSignIn: () => fixtures.cancel() }));
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => ({ signIn: fixtures.signIn }) }));
vi.mock("./cloud/errors", () => ({ cloudErrorMessage: () => "Try again." }));
vi.mock("./AppSymbol", () => ({ AppSymbol: "AppSymbol" }));
vi.mock("./Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("./haptics", () => ({ haptics: { tap: fixtures.tap } }));
vi.mock("./pressFeedback", () => ({ usePressFeedback: () => ({ android_ripple: { color: "ripple" }, pressed: { opacity: 0.7 } }) }));
vi.mock("./ThemeProvider", () => ({
	useTheme: () => new Proxy({}, { get: (_target, key) => `#${String(key)}` }),
	useThemedStyles: (make: (t: unknown) => unknown) => make(new Proxy({}, { get: (_target, key) => `#${String(key)}` })),
}));

import { AccountExpiredBanner } from "./AccountExpiredBanner";

const PERSON = { id: "u1", email: "me@example.com" };
let renderer: ReactTestRenderer | undefined;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); fixtures.signIn.mockClear(); fixtures.cancel.mockClear(); fixtures.tap.mockClear(); fixtures.os = "ios"; });
afterEach(() => { act(() => renderer?.unmount()); vi.unstubAllGlobals(); });

function render() {
	act(() => { renderer = create(<AccountExpiredBanner />); });
	return renderer!.root;
}
const texts = (root: ReactTestInstance) => root.findAll((node) => (node.type as unknown) === "Text").map((node) => node.props.children);
const button = (root: ReactTestInstance, label: string) => root.find((node) => (node.type as unknown) === "Pressable" && texts(node).includes(label));

it.each([["signed-in"], ["signed-out"], ["loading"], ["refreshing"]])("says nothing while %s", (kind) => {
	fixtures.state = { kind, account: PERSON };
	expect(render().findAll((node) => node.props.accessibilityRole === "alert")).toEqual([]);
});

it("keeps the signed-out message readable beside or above Sign in", () => {
	fixtures.state = { kind: "expired", account: PERSON };
	const root = render();
	expect(texts(root)).toEqual(["Signed out of Orchestrator", "Sign in"]);
	expect(root.findByProps({ children: "Signed out of Orchestrator" }).props.numberOfLines).toBeUndefined();
	act(() => button(root, "Sign in").props.onPress());
	expect(fixtures.signIn).toHaveBeenCalledOnce();
	expect(fixtures.tap).toHaveBeenCalledOnce();
});

it("shows the sign-in under way instead of its action", () => {
	fixtures.state = { kind: "signing-in", account: PERSON };
	const root = render();
	expect(texts(root)).toEqual(["Signed out of Orchestrator"]);
	expect(root.find((node) => (node.type as unknown) === "Spinner").props.accessibilityLabel).toBe("Signing in");
});

it("does not appear for a first sign-in", () => {
	fixtures.state = { kind: "signing-in" };
	expect(render().findAll((node) => node.props.accessibilityRole === "alert")).toEqual([]);
});

// Each platform's own press feedback: iOS dims the text, Android ripples.
it.each([["ios"], ["android"]])("presses the way %s does", (os) => {
	fixtures.os = os;
	fixtures.state = { kind: "expired", account: PERSON };
	const action = button(render(), "Sign in");
	expect(action.props.android_ripple).toEqual({ color: "ripple" });
	const pressed = (action.props.style as (state: { pressed: boolean }) => unknown[])({ pressed: true });
	expect(pressed).toContainEqual(os === "ios" ? { opacity: 0.35 } : { opacity: 0.7 });
});

it.each([["ios"], ["android"]])("allows the browser instruction and actions to wrap on %s", (os) => {
	fixtures.os = os;
	fixtures.state = { kind: "signing-in", account: PERSON, waitingForBrowser: true };
	const root = render();
	expect(texts(root)).toEqual(["Finish signing in", "Cancel", "Continue"]);
	expect(root.findByProps({ children: "Finish signing in" }).props.numberOfLines).toBeUndefined();
	expect(root.findByProps({ accessibilityRole: "alert" }).props.style.flexWrap).toBe("wrap");
	act(() => button(root, "Continue").props.onPress());
	expect(fixtures.signIn).toHaveBeenCalledWith({ resume: true });
	act(() => button(root, "Cancel").props.onPress());
	expect(fixtures.cancel).toHaveBeenCalledOnce();
});

it("says a sign-in didn't finish, with Try again and the reason for screen readers", () => {
	fixtures.state = { kind: "sign-in-failed", account: PERSON, message: "This sign-in couldn't be verified. Try again." };
	const root = render();
	expect(texts(root)).toEqual(["Sign-in didn't finish", "Try again"]);
	expect(root.find((node) => node.props.accessibilityRole === "alert").props.accessibilityHint).toBe("This sign-in couldn't be verified. Try again.");
	act(() => button(root, "Try again").props.onPress());
	expect(fixtures.signIn).toHaveBeenCalledWith(undefined);
});
