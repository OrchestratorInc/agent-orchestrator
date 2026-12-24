import { createElement, type ReactNode } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Account, AccountState } from "./account";

const fixtures = vi.hoisted(() => ({
	state: { kind: "signed-out" } as AccountState,
	stored: null as Account | null,
	hosts: [] as { id: string }[],
	cloud: false,
	loadAccount: vi.fn(),
	signIn: vi.fn(),
	sync: vi.fn(async (_account: unknown) => {}),
	reloadConfig: vi.fn(async () => null),
	complete: vi.fn(),
	alert: vi.fn(),
	push: vi.fn(),
	replace: vi.fn(),
	offerPush: false,
	listeners: new Set<() => void>(),
	focused: true,
}));
const host = vi.hoisted(() => (name: string) => ({ children, ...props }: { children?: ReactNode }) => createElement(name, props, children));
vi.mock("react-native", () => ({
	Alert: { alert: fixtures.alert },
	Image: host("Image"),
	StyleSheet: { create: <T,>(styles: T) => styles },
	Text: host("Text"),
	View: host("View"),
}));
vi.mock("react-native-reanimated", () => ({
	default: { View: host("Animated.View") },
	Easing: { linear: (value: number) => value },
	useAnimatedStyle: () => ({}),
	useSharedValue: (value: number) => ({ value }),
	withRepeat: (value: unknown) => value,
	withTiming: (value: unknown) => value,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }) }));
vi.mock("expo-router", async () => {
	const { useSyncExternalStore } = await import("react");
	const subscribe = (listener: () => void) => { fixtures.listeners.add(listener); return () => { fixtures.listeners.delete(listener); }; };
	return {
		useIsFocused: () => useSyncExternalStore(subscribe, () => fixtures.focused),
		useNavigation: () => ({ dispatch: vi.fn(), isFocused: () => fixtures.focused }),
		useRouter: () => ({ push: fixtures.push, replace: fixtures.replace }),
	};
});
vi.mock("../lib/account", async () => {
	const { useSyncExternalStore } = await import("react");
	return {
		loadAccount: fixtures.loadAccount,
		signInToAccount: fixtures.signIn,
		useAccountState: () => useSyncExternalStore((listener) => {
			fixtures.listeners.add(listener);
			return () => { fixtures.listeners.delete(listener); };
		}, () => fixtures.state),
	};
});
vi.mock("../lib/accountHosts", () => ({ syncAccountHosts: fixtures.sync }));
vi.mock("../lib/AppSymbol", () => ({ AppSymbol: host("AppSymbol") }));
vi.mock("../lib/hosts", () => ({ loadHosts: async () => fixtures.hosts }));
vi.mock("../lib/push", () => ({ shouldOfferPushPrompt: async () => fixtures.offerPush }));
vi.mock("../lib/onboardingNavigation", () => ({ completeOnboarding: fixtures.complete }));
vi.mock("../lib/store", () => ({
	useApp: () => ({ reloadConfig: fixtures.reloadConfig }),
	useAppSelector: (selector: (s: { reloadConfig: typeof fixtures.reloadConfig }) => unknown) => selector({ reloadConfig: fixtures.reloadConfig }),
}));
vi.mock("../lib/cloud/CloudProvider", () => ({
	useCloud: () => ({ client: { getMe: async () => { if (!fixtures.cloud) throw new Error("no cloud"); return {}; } } }),
}));
vi.mock("../lib/ui", () => ({ Button: host("Button"), MASCOT_ASPECT: 1 }));
vi.mock("../assets/mascot.png", () => ({ default: 1 }));
vi.mock("../lib/ThemeProvider", () => {
	const theme = new Proxy({}, { get: (_target, key) => `#${String(key)}` });
	return { useTheme: () => theme, useThemedStyles: (make: (t: unknown) => unknown) => make(theme) };
});
vi.mock("../lib/telemetry/events", () => ({ MOBILE_EVENTS: { onboardingStarted: "started", onboardingCompleted: "completed" } }));
vi.mock("../lib/telemetry/runtime", () => ({ mobileTelemetry: () => null }));
vi.mock("../lib/useReducedMotion", () => ({ useReducedMotion: () => true }));
vi.mock("../lib/tokens", () => ({
	radius: { lg: 12 },
	space: new Proxy({}, { get: () => 8 }),
	type: new Proxy({}, { get: () => ({}) }),
}));
vi.mock("../lib/RouteErrorBoundary", () => ({ RouteErrorBoundary: () => null }));

import OnboardingScreen from "../app/onboarding";

const B = { id: "user_b", email: "b@example.com" };
let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.state = { kind: "signed-out" };
	fixtures.stored = null;
	fixtures.hosts = [];
	fixtures.cloud = false;
	fixtures.focused = true;
	fixtures.offerPush = false;
	for (const mock of [fixtures.sync, fixtures.reloadConfig, fixtures.complete, fixtures.alert, fixtures.push, fixtures.replace]) mock.mockClear();
	fixtures.loadAccount.mockReset().mockImplementation(async () => fixtures.stored);
	fixtures.signIn.mockReset();
});
afterEach(() => { act(() => renderer?.unmount()); vi.unstubAllGlobals(); });

async function settle() {
	for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); });
}
async function setAccount(next: AccountState) {
	fixtures.state = next;
	fixtures.stored = "account" in next && next.account && next.kind !== "expired" ? next.account : null;
	await act(async () => { for (const listener of fixtures.listeners) listener(); });
	await settle();
}
async function setFocused(focused: boolean) {
	fixtures.focused = focused;
	await act(async () => { for (const listener of fixtures.listeners) listener(); });
	await settle();
}
async function mount() {
	await act(async () => { renderer = create(<OnboardingScreen />); });
	await settle();
}
const signInButton = () => renderer!.root.findAll((node) => (node.type as unknown) === "Button" && /Sign in|signing in/.test(String(node.props.title)))[0]!;

it("stays put while signed out", async () => {
	await mount();
	expect(fixtures.loadAccount).not.toHaveBeenCalled();
	expect(fixtures.complete).not.toHaveBeenCalled();
});

// An Android sign-in finished from its browser callback, or any other way
// than this screen's button: the board, without a second tap.
it("goes on to the board when an account signs in while it is up", async () => {
	await mount();
	fixtures.hosts = [{ id: "h_b" }];
	await setAccount({ kind: "signed-in", account: B });
	expect(fixtures.signIn).not.toHaveBeenCalled();
	expect(fixtures.sync).toHaveBeenCalledWith(B);
	expect(fixtures.reloadConfig).toHaveBeenCalledOnce();
	expect(fixtures.complete).toHaveBeenCalledOnce();
});

it("offers notifications before the board to a phone that hasn't answered the OS prompt", async () => {
	fixtures.offerPush = true;
	fixtures.hosts = [{ id: "h_b" }];
	await mount();
	await setAccount({ kind: "signed-in", account: B });
	expect(fixtures.replace).toHaveBeenCalledExactlyOnceWith("/allow-notifications");
	expect(fixtures.complete).not.toHaveBeenCalled();
});

it("goes on to the board for an account with Cloud and no machine", async () => {
	fixtures.cloud = true;
	await mount();
	await setAccount({ kind: "signed-in", account: B });
	expect(fixtures.complete).toHaveBeenCalledOnce();
	expect(fixtures.alert).not.toHaveBeenCalled();
});

it("asks for a machine once per account, not again on a token refresh", async () => {
	await mount();
	await setAccount({ kind: "signed-in", account: B });
	await setAccount({ kind: "refreshing", account: B });
	await setAccount({ kind: "signed-in", account: B });
	expect(fixtures.complete).not.toHaveBeenCalled();
	expect(fixtures.alert).toHaveBeenCalledOnce();
	expect(fixtures.alert.mock.calls[0]![0]).toBe("No machines yet");
});

it("brings in its own button's sign-in once", async () => {
	fixtures.hosts = [{ id: "h_b" }];
	let finish!: (account: Account) => void;
	fixtures.signIn.mockImplementation(() => new Promise<Account>((resolve) => { finish = resolve; }));
	await mount();
	await act(async () => { signInButton().props.onPress(); });
	await settle();
	expect(fixtures.signIn).toHaveBeenCalledOnce();
	// The account lands (and says so) before the button's sign-in resolves.
	await setAccount({ kind: "signed-in", account: B });
	await act(async () => { finish(B); });
	await settle();
	expect(fixtures.sync).toHaveBeenCalledOnce();
	expect(fixtures.complete).toHaveBeenCalledOnce();
});

// Under the scanner or the manual form, going on to the board would close the
// pairing under way: it waits for this screen to be in front again.
it("waits for the pairing screen above it to close", async () => {
	fixtures.hosts = [{ id: "h_b" }];
	await mount();
	await setFocused(false);
	await setAccount({ kind: "signed-in", account: B });
	expect(fixtures.sync).not.toHaveBeenCalled();
	expect(fixtures.complete).not.toHaveBeenCalled();
	await setFocused(true);
	expect(fixtures.sync).toHaveBeenCalledWith(B);
	expect(fixtures.complete).toHaveBeenCalledOnce();
});

it("doesn't cut short a pairing started while the account's machines come in", async () => {
	let synced!: () => void;
	fixtures.sync.mockImplementationOnce(() => new Promise<void>((resolve) => { synced = resolve; }));
	await mount();
	await setAccount({ kind: "signed-in", account: B });
	expect(fixtures.sync).toHaveBeenCalledOnce();
	await setFocused(false);
	await act(async () => { synced(); });
	await settle();
	expect(fixtures.complete).not.toHaveBeenCalled();
	expect(fixtures.alert).not.toHaveBeenCalled();
	fixtures.cloud = true;
	await setFocused(true);
	expect(fixtures.complete).toHaveBeenCalledOnce();
});
