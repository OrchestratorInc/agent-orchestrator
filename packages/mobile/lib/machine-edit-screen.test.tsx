import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ServerConfig } from "./config";
import type { Host } from "./hosts";

const fixtures = vi.hoisted(() => ({
	platform: { OS: "ios" },
	findHost: vi.fn<(id: string) => Promise<Host | null>>(async () => null),
	loadHosts: vi.fn<() => Promise<Host[]>>(async () => []),
	routeKey: undefined as string | undefined,
	activeHost: vi.fn<() => Promise<Host | null>>(async () => null),
	save: vi.fn(async (): Promise<{ routeChanged: boolean; appearanceError?: Error }> => ({ routeChanged: false })),
	reloadConfig: vi.fn(async () => {}),
	reloadHostMetadata: vi.fn(async () => {}),
	alert: vi.fn(),
	back: vi.fn(),
	replace: vi.fn(),
	canGoBack: true,
	routeId: "a",
	setSheetOptions: vi.fn(),
	setPageOptions: vi.fn(),
	dispatch: vi.fn(),
	announce: vi.fn(),
	preventRemove: { prevent: false, callback: undefined as undefined | ((event: { data: { action: unknown } }) => void) },
	letGo: vi.fn(),
	order: [] as string[],
	hostStates: [] as { hostId: string; connection: "closed" | "connecting" | "open"; loading: boolean; config: ServerConfig | null }[],
	haptics: { success: vi.fn(), warning: vi.fn(), select: vi.fn() },
	theme: { accent: "accent", bgBase: "base", bgElevated: "card", green: "green", highlight: "caret", red: "red", textPrimary: "ink", textSecondary: "gray", textTertiary: "dim" },
}));

vi.mock("./headerPill", async () => {
	const React = await import("react");
	return {
		PillHeaderRight: ({ children }: { children?: React.ReactNode }) => children ?? null,
		HeaderPillButton: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("HeaderPillButton", props, children),
	};
});
vi.mock("expo-router", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	const router = { back: fixtures.back, canGoBack: () => fixtures.canGoBack, replace: fixtures.replace };
	const navigation = { setOptions: fixtures.setPageOptions, getParent: () => ({ setOptions: fixtures.setSheetOptions }), dispatch: fixtures.dispatch };
	return {
		Stack: { Toolbar: Object.assign(host("StackToolbar"), { Button: host("StackToolbarButton"), View: host("StackToolbarView") }) },
		useLocalSearchParams: () => ({ id: fixtures.routeId, key: fixtures.routeKey }),
		useNavigation: () => navigation,
		useRouter: () => router,
	};
});
vi.mock("expo-router/react-navigation", () => ({
	usePreventRemove: (prevent: boolean, callback: (event: { data: { action: unknown } }) => void) => {
		fixtures.preventRemove.prevent = prevent;
		fixtures.preventRemove.callback = callback;
		return fixtures.letGo;
	},
}));
vi.mock("react-native", () => ({
	Text: "Text",
	AccessibilityInfo: { announceForAccessibilityWithOptions: fixtures.announce },
	Alert: { alert: fixtures.alert },
	Platform: fixtures.platform,
	StyleSheet: { create: (styles: object) => styles },
	View: "View",
}));
vi.mock("@expo/ui", () => ({ Host: "Host" }));
vi.mock("@expo/ui/swift-ui", async () => (await import("./nativeFormTestDoubles")).swiftUIDouble());
vi.mock("@expo/ui/swift-ui/modifiers", async () => {
	const doubles = await import("./nativeFormTestDoubles");
	return doubles.modifierDouble(doubles.swiftUIModifierNames);
});
vi.mock("./accountHosts", () => ({ shareHostName: vi.fn(async () => {}) }));
vi.mock("./environmentActions", () => ({ saveEnvironmentMachine: fixtures.save }));
vi.mock("./hosts", () => ({
	activeHost: fixtures.activeHost,
	findHost: fixtures.findHost,
	loadHosts: fixtures.loadHosts,
	// The machine a stand-in route's key names, as lib/hosts resolves it.
	followHostId: (held: { id: string; unidentifiedKey?: string }, stored: readonly Host[]) =>
		held.id !== "" ? held.id : stored.find((host) => host.unidentifiedKey === held.unidentifiedKey)?.id ?? null,
}));
vi.mock("./store", () => ({
	useApp: () => ({
		hostStates: fixtures.hostStates,
		configForHost: () => null,
		reloadConfig: fixtures.reloadConfig,
		reloadHostMetadata: fixtures.reloadHostMetadata,
	}),
}));
vi.mock("./haptics", () => ({ haptics: fixtures.haptics }));
vi.mock("./Spinner", () => ({ Spinner: "Spinner" }));
vi.mock("./ui", () => ({ EmptyState: "EmptyState" }));
vi.mock("./RouteErrorBoundary", () => ({ RouteErrorBoundary: () => null }));
vi.mock("./ThemeProvider", () => ({
	useTheme: () => fixtures.theme,
	useThemeState: () => ({ scheme: "dark", theme: fixtures.theme }),
}));

import MachineEditScreen from "../app/settings/machine/[id]/edit";
import { MachineSaveError } from "./environmentEditor";

const a: Host = {
	id: "a",
	name: "Studio Mac",
	platform: "darwin",
	token: "secret",
	lastConnected: 2,
	appearance: { symbol: "laptop" },
	endpoints: [
		{ kind: "lan", host: "192.168.1.24", port: 3011, secure: false },
		{ kind: "tailscale", host: "studio.tail123.ts.net", port: 3011, secure: true },
	],
};
const onTailscale: ServerConfig = { host: "studio.tail123.ts.net", httpPort: "3011", muxPort: "3012", secure: true, password: "secret", hostId: "a", endpointKind: "tailscale" };

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("requestAnimationFrame", (callback: () => void) => { callback(); return 0; });
	fixtures.order.length = 0;
	fixtures.letGo.mockReset();
	fixtures.letGo.mockImplementation(() => fixtures.order.push("let go"));
	fixtures.platform.OS = "ios";
	for (const mock of [fixtures.findHost, fixtures.activeHost, fixtures.save, fixtures.reloadConfig, fixtures.reloadHostMetadata, fixtures.alert, fixtures.back, fixtures.replace, fixtures.setSheetOptions, fixtures.setPageOptions, fixtures.dispatch, fixtures.announce]) mock.mockReset();
	fixtures.dispatch.mockImplementation(() => fixtures.order.push("leave"));
	fixtures.findHost.mockResolvedValue(a);
	fixtures.canGoBack = true;
	fixtures.routeId = "a";
	fixtures.routeKey = undefined;
	fixtures.loadHosts.mockReset();
	fixtures.activeHost.mockResolvedValue(a);
	// Counted per test: a save that fails in one must not count in the next.
	for (const fn of Object.values(fixtures.haptics)) fn.mockClear();
	fixtures.save.mockResolvedValue({ routeChanged: false });
	fixtures.reloadHostMetadata.mockResolvedValue(undefined);
	fixtures.reloadConfig.mockResolvedValue(undefined);
	fixtures.hostStates = [{ hostId: "a", connection: "open", loading: false, config: onTailscale }];
	fixtures.preventRemove.prevent = false;
	fixtures.preventRemove.callback = undefined;
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});

afterEach(async () => {
	if (renderer) await act(async () => renderer?.unmount());
	renderer = undefined;
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function open() {
	await act(async () => { renderer = create(<MachineEditScreen />); });
}

type Modifier = { $type: string; args: unknown[] };
const modifiersOf = (node: ReactTestInstance) => (node.props.modifiers ?? []) as Modifier[];
const field = (testID: string) => renderer!.root.find((node) => typeof node.type === "string" && node.props.testID === testID);
async function type(testID: string, text: string) {
	const node = field(testID);
	await act(async () => node.props.onTextChange(text));
}
const save = () => renderer!.root.findByType("StackToolbarButton" as never);
const connectionSection = () => renderer!.root.findAllByType("Section" as never)[1];

describe("editing a machine", () => {
	it("starts from the machine as saved, on the route the phone is connected over", async () => {
		await open();
		expect(field("environment-name-a").props.text.value).toBe("Studio Mac");
		expect(field("environment-host-a").props.text.value).toBe("studio.tail123.ts.net");
		expect(field("environment-port-a").props.text.value).toBe("3011");
		expect(field("environment-password-a").type).toBe("SecureField");
		expect(field("environment-password-a").props.text.value).toBe("secret");
		// The address decides TLS when the route is saved; there is nothing to switch.
		expect(renderer!.root.findAll((node) => node.props.testID === "environment-tls-a" || node.props.label === "Use TLS")).toEqual([]);
		expect(renderer!.root.findByType("Picker" as never).props.selection).toBe("laptop");
		for (const [testID, label] of [["environment-name-a", "Name"], ["environment-host-a", "Host"], ["environment-port-a", "API port"], ["environment-password-a", "Password"]]) {
			expect(modifiersOf(field(testID))).toContainEqual({ $type: "accessibilityLabel", args: [label] });
		}
	});

	it("saves from the bar once something changed, then goes back", async () => {
		await open();
		expect(save().props).toMatchObject({ children: "Save", accessibilityLabel: "Save machine changes", disabled: true });
		await type("environment-name-a", "Travel Mac");
		await type("environment-host-a", "travel.tail123.ts.net");
		act(() => renderer!.root.findByType("Picker" as never).props.onSelectionChange("cloud"));
		expect(save().props.disabled).toBe(false);
		await act(async () => save().props.onPress());
		expect(fixtures.save).toHaveBeenCalledWith(a, expect.objectContaining({
			machineName: "Travel Mac",
			appearance: { symbol: "cloud" },
			endpointIndex: 1,
			config: expect.objectContaining({ host: "travel.tail123.ts.net", httpPort: "3011", password: "secret", secure: true }),
		}), "ios");
		expect(fixtures.reloadHostMetadata).toHaveBeenCalledOnce();
		expect(fixtures.haptics.success).toHaveBeenCalledOnce();
		expect(fixtures.back).toHaveBeenCalledOnce();
		// It leaves through the hold rather than letting go in the commit that
		// pops it: on Android that changes the header of a page already out of
		// its stack, and react-native-screens throws (the app went black).
		expect(fixtures.preventRemove.prevent).toBe(true);
		const action = { type: "GO_BACK" };
		act(() => fixtures.preventRemove.callback?.({ data: { action } }));
		expect(fixtures.dispatch).toHaveBeenCalledWith(action);
		// React Navigation 8 holds a re-dispatched removal again: let go first.
		expect(fixtures.order).toEqual(["let go", "leave"]);
		expect(fixtures.alert).not.toHaveBeenCalled();
	});

	// Opened at the stand-in route after the machine adopted an id: the key
	// the route carries finds it at the id it has now.
	it("edits a machine opened by its key after it adopted an id", async () => {
		fixtures.routeId = "unidentified";
		fixtures.routeKey = "key-a";
		fixtures.findHost.mockResolvedValue(null);
		fixtures.loadHosts.mockResolvedValue([{ ...a, unidentifiedKey: "key-a" }]);
		await open();
		expect(renderer!.root.findAllByType("EmptyState" as never)).toHaveLength(0);
	});

	// Settings opens a machine with no id yet (carried over from the
	// single-server config) at a stand-in address. Opened from a link, with no
	// page under it, a save lands back on that machine's page.
	it("edits a machine that has no id yet, and lands back on its page", async () => {
		fixtures.routeId = "unidentified";
		fixtures.canGoBack = false;
		fixtures.findHost.mockResolvedValue({ ...a, id: "" });
		await open();
		expect(fixtures.findHost).toHaveBeenCalledWith("");
		await type("environment-name-", "Travel Mac");
		await act(async () => save().props.onPress());
		expect(fixtures.save).toHaveBeenCalledWith({ ...a, id: "" }, expect.objectContaining({ machineName: "Travel Mac" }), "ios");
		expect(fixtures.replace).toHaveBeenCalledWith("/settings/machine/unidentified");
	});

	it("reconnects the default machine over a changed route", async () => {
		fixtures.save.mockResolvedValue({ routeChanged: true });
		await open();
		await type("environment-port-a", "3012");
		await act(async () => save().props.onPress());
		expect(fixtures.reloadConfig).toHaveBeenCalledOnce();
	});

	// A local storage failure on the icon is not the machine being offline, and
	// the route that did save still reconnects the default machine.
	it("reconnects over a saved route and stays open when only the icon failed to save", async () => {
		const message = "The connection was saved, but the icon couldn't be. Try Save again.";
		fixtures.save.mockResolvedValue({ routeChanged: true, appearanceError: new MachineSaveError(message, "host") });
		await open();
		await type("environment-port-a", "3012");
		await act(async () => save().props.onPress());
		expect(fixtures.reloadHostMetadata).toHaveBeenCalledOnce();
		expect(fixtures.reloadConfig).toHaveBeenCalledOnce();
		expect(fixtures.back).not.toHaveBeenCalled();
		expect(connectionSection().props.footer.props).toMatchObject({ error: true, children: message });
	});

	it("keeps the editor and says what failed under the connection fields", async () => {
		fixtures.save.mockRejectedValue(new MachineSaveError("That code or password was rejected. Get a new code and try again.", "password"));
		await open();
		await type("environment-password-a", "wrong");
		await act(async () => save().props.onPress());
		expect(fixtures.back).not.toHaveBeenCalled();
		expect(fixtures.haptics.warning).toHaveBeenCalledOnce();
		expect(connectionSection().props.footer.props).toMatchObject({ error: true, children: "That code or password was rejected. Get a new code and try again." });
		// A footer isn't read out as it appears, so the screen reader is told.
		expect(fixtures.announce).toHaveBeenCalledWith("That code or password was rejected. Get a new code and try again.", { queue: true });
		await type("environment-password-a", "right");
		// Cleared but still mounted, so the field being typed in keeps focus.
		expect(connectionSection().props.footer.props).toMatchObject({ error: false, children: undefined });
	});

	it("explains an out-of-range port and keeps Save off", async () => {
		await open();
		await type("environment-port-a", "70000");
		expect(connectionSection().props.footer.props.children).toBe("Enter a port from 1 to 65535.");
		expect(save().props.disabled).toBe(true);
	});

	it("shows a spinner in Save's place while the save runs", async () => {
		let finish!: () => void;
		fixtures.save.mockReturnValue(new Promise((resolve) => { finish = () => resolve({ routeChanged: false }); }));
		await open();
		await type("environment-name-a", "Travel Mac");
		await act(async () => { void save().props.onPress(); });
		expect(renderer!.root.findByType("StackToolbarView" as never).findByType("Spinner" as never).props.accessibilityLabel).toBe("Saving changes");
		expect(field("environment-name-a").props.modifiers).toContainEqual({ $type: "disabled", args: [true] });
		await act(async () => finish());
	});
});

describe("leaving with unsaved changes", () => {
	// A swipe back or a back would throw the edits away, so the page holds
	// itself and Settings around it and asks first, only while there is
	// something to lose.
	it("holds the page and Settings only while there are unsaved changes", async () => {
		await open();
		expect(fixtures.setSheetOptions).not.toHaveBeenCalled();
		expect(fixtures.preventRemove.prevent).toBe(false);
		await type("environment-name-a", "Travel Mac");
		expect(fixtures.setSheetOptions).toHaveBeenLastCalledWith({ gestureEnabled: false });
		expect(fixtures.setPageOptions).toHaveBeenLastCalledWith({ gestureEnabled: false });
		expect(fixtures.preventRemove.prevent).toBe(true);
		await type("environment-name-a", "Studio Mac");
		expect(fixtures.setSheetOptions).toHaveBeenLastCalledWith({ gestureEnabled: true });
		expect(fixtures.setPageOptions).toHaveBeenLastCalledWith({ gestureEnabled: true });
		expect(fixtures.preventRemove.prevent).toBe(false);
	});

	it("asks before discarding, and leaves only on Discard", async () => {
		await open();
		await type("environment-name-a", "Travel Mac");
		const action = { type: "GO_BACK" };
		act(() => fixtures.preventRemove.callback?.({ data: { action } }));
		const [title, , buttons] = fixtures.alert.mock.calls.at(-1)!;
		expect(title).toBe("Discard changes?");
		buttons.find((button: { text: string }) => button.text === "Keep editing").onPress?.();
		expect(fixtures.dispatch).not.toHaveBeenCalled();
		expect(fixtures.letGo).not.toHaveBeenCalled();
		expect(fixtures.preventRemove.prevent).toBe(true);
		await act(async () => buttons.find((button: { text: string; style: string }) => button.text === "Discard" && button.style === "destructive").onPress());
		expect(fixtures.preventRemove.prevent).toBe(false);
		expect(fixtures.dispatch).toHaveBeenCalledWith(action);
		// Otherwise React Navigation 8 holds the re-dispatch and asks again.
		expect(fixtures.order).toEqual(["let go", "leave"]);
	});

	it("lets Settings swipe back again when the page closes mid-edit", async () => {
		await open();
		await type("environment-name-a", "Travel Mac");
		await act(async () => renderer?.unmount());
		renderer = undefined;
		expect(fixtures.setSheetOptions).toHaveBeenLastCalledWith({ gestureEnabled: true });
		expect(fixtures.setPageOptions).toHaveBeenLastCalledWith({ gestureEnabled: true });
	});
});

describe("an account machine", () => {
	it("edits only the name and icon, and says where the route comes from", async () => {
		fixtures.findHost.mockResolvedValue({ ...a, accountUserId: "user-a" });
		await open();
		expect(renderer!.root.findAll((node) => node.props.testID === "environment-host-a")).toHaveLength(0);
		expect(renderer!.root.findAll((node) => node.props.testID === "environment-password-a")).toHaveLength(0);
		expect(field("environment-account-managed-a").props.label).toBe("Address");
		expect(connectionSection().props.footer.props.children).toMatch(/come from your account/);
		await type("environment-name-a", "Studio");
		await act(async () => save().props.onPress());
		expect(fixtures.save).toHaveBeenCalledWith(expect.objectContaining({ accountUserId: "user-a" }), expect.objectContaining({
			machineName: "Studio",
			config: expect.objectContaining({ host: "studio.tail123.ts.net", password: "secret" }),
		}), "ios");
	});
});

describe("saving on Android", () => {
	// A pill of its own over the clear bar, not a bare check on the frost.
	it("saves from a labelled pill over the clear bar", async () => {
		fixtures.platform.OS = "android";
		await open();
		const pill = () => renderer!.root.findByType("HeaderPillButton" as never);
		expect(pill().props).toMatchObject({ icon: "checkmark", label: "Save machine changes", disabled: true });
		expect(renderer!.root.findAllByType("StackToolbarButton" as never)).toHaveLength(0);
	});
});
