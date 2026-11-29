import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	state: { kind: "signed-in" } as { kind: string; account?: { id: string; email: string } },
	signIn: vi.fn(async () => null),
}));
vi.mock("react-native", () => ({ Alert: { alert: vi.fn() } }));
vi.mock("./account", () => ({ useAccountState: () => fixtures.state }));
vi.mock("./cloud/CloudProvider", () => ({ useCloud: () => ({ signIn: fixtures.signIn }) }));
vi.mock("./cloud/errors", () => ({ cloudErrorMessage: () => "Try again." }));
vi.mock("./InlineBanner", () => ({ InlineBanner: "InlineBanner" }));

import { AccountExpiredBanner } from "./AccountExpiredBanner";

const PERSON = { id: "u1", email: "me@example.com" };
let renderer: ReactTestRenderer | undefined;
beforeEach(() => { vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); fixtures.signIn.mockClear(); });
afterEach(() => { act(() => renderer?.unmount()); vi.unstubAllGlobals(); });

function render() {
	act(() => { renderer = create(<AccountExpiredBanner />); });
	return renderer!.root.findAll((node) => (node.type as unknown) === "InlineBanner");
}

it.each([["signed-in"], ["signed-out"], ["loading"], ["refreshing"]])("says nothing while %s", (kind) => {
	fixtures.state = { kind, account: PERSON };
	expect(render()).toEqual([]);
});

it("says the session expired, with the way to sign in again", () => {
	fixtures.state = { kind: "expired", account: PERSON };
	const [banner] = render();
	expect(banner?.props).toMatchObject({ title: "Your Orchestrator session expired", action: "Sign in", accessibilityRole: "alert" });
	act(() => banner!.props.onPress());
	expect(fixtures.signIn).toHaveBeenCalledOnce();
});

it("stays, without an action, while the person signs in again", () => {
	fixtures.state = { kind: "signing-in", account: PERSON };
	const [banner] = render();
	expect(banner?.props).toMatchObject({ action: "Signing in…", onPress: undefined });
});

it("does not appear for a first sign-in", () => {
	fixtures.state = { kind: "signing-in" };
	expect(render()).toEqual([]);
});
