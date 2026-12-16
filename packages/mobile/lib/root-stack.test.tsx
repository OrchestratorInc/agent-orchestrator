import { act, create } from "react-test-renderer";
import { afterEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	platform: { OS: "ios" },
	theme: new Proxy({}, { get: (_target, property) => `#${String(property)}` }),
}));
vi.mock("./headerPill", () => ({ pillHeaderOptions: () => ({}), pillScreenLayout: undefined, PillHeaderFrame: ({ children }: { children: unknown }) => children }));
vi.mock("react-native", () => ({ Platform: fixtures.platform, View: "View" }));
vi.mock("expo-router", async () => {
	const React = await import("react");
	const Stack = Object.assign(({ children, ...props }: { children?: React.ReactNode }) => React.createElement("Stack", props, children), { Screen: "StackScreen" });
	return { Stack, ThemeProvider: "NavigationThemeProvider", DarkTheme: { colors: {} }, DefaultTheme: { colors: {} } };
});
vi.mock("expo-router/react-navigation", () => ({
	getFocusedRouteNameFromRoute: (route: { state?: { index?: number; routes: { name: string }[] } }) =>
		route.state?.routes[route.state.index ?? 0]?.name,
}));
vi.mock("./appFonts", () => ({ appFonts: {} }));
vi.mock("@expo-google-fonts/geist-mono/400Regular", () => ({ GeistMono_400Regular: 4 }));
vi.mock("expo-font", () => ({ useFonts: () => [true, null] }));
vi.mock("expo-splash-screen", () => ({ preventAutoHideAsync: vi.fn(async () => {}), hideAsync: vi.fn(async () => {}) }));
vi.mock("expo-status-bar", () => ({ StatusBar: "StatusBar" }));
vi.mock("react-native-gesture-handler", () => ({ GestureHandlerRootView: "GestureHandlerRootView" }));
vi.mock("react-native-keyboard-controller", () => ({ KeyboardProvider: "KeyboardProvider" }));
vi.mock("./KeyboardResumeResync", () => ({ KeyboardResumeResync: () => null }));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaProvider: "SafeAreaProvider" }));
vi.mock("./ThemeProvider", () => ({ ThemeProvider: "ThemeProvider", useTheme: () => fixtures.theme, useThemeState: () => ({ scheme: "dark" }) }));
const themeStore = vi.hoisted(() => ({ sync: null as { preference: "system"; style: "orchestrate" } | null }));
vi.mock("./themeStore", () => ({ loadThemeSettings: async () => ({ preference: "system", style: "orchestrate" }), readThemeSettingsSync: () => themeStore.sync }));
const boardSections = vi.hoisted(() => ({ gate: undefined as Promise<void> | undefined }));
vi.mock("./boardSectionsStore", () => ({ loadBoardSections: () => boardSections.gate ?? Promise.resolve(), hydrateBoardSectionsSync: () => false }));
vi.mock("./store", () => ({ AppProvider: "AppProvider", startLaunchConnect: () => {} }));
vi.mock("./KeyboardPreloader", () => ({ KeyboardPreloader: () => null }));
vi.mock("./warmMainQueueModules", () => ({ warmMainQueueModules: () => {} }));
vi.mock("./cloud/CloudProvider", () => ({ CloudProvider: "CloudProvider" }));
vi.mock("./cloud/renderAccess", () => ({ CloudRenderAccessRoot: "CloudRenderAccessRoot" }));
vi.mock("./OnboardingGate", () => ({ OnboardingGate: () => null }));
vi.mock("./RouteRestorer", () => ({ RouteRestorer: () => null }));
vi.mock("./files/reviewPersistence", () => ({ startReviewPersistence: async () => {} }));
vi.mock("./incomingShare", () => ({ sweepSharedFiles: () => {} }));
vi.mock("./TelemetryManager", () => ({ TelemetryManager: () => null }));
vi.mock("./PushManager", () => ({ PushManager: () => null }));
vi.mock("./UpdatesManager", () => ({ UpdatesManager: () => null }));
vi.mock("./UpdateScreen", () => ({ UpdateScreen: () => null }));
vi.mock("./UpdateRouteKeeper", () => ({ UpdateRouteKeeper: () => null }));
vi.mock("./StoreUpdateManager", () => ({ StoreUpdateManager: () => null }));

import RootLayout, { unstable_settings } from "../app/_layout";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function renderRoot(platform: string) {
	fixtures.platform.OS = platform;
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
	let renderer!: ReturnType<typeof create>;
	await act(async () => { renderer = create(<RootLayout />); });
	return renderer;
}

const pushedPages = ["session/[id]", "review/[sessionId]", "reviewer/[reviewId]", "shell/[handleId]", "preview/[id]", "files/[sessionId]/index", "files/[sessionId]/file", "project/[id]"];

describe("root splash", () => {
	// A board drawn before its saved folds are read opens Pinned and then snaps
	// it shut a tick later.
	it("draws nothing until the board's saved folds are read", async () => {
		let release = () => {};
		boardSections.gate = new Promise((resolve) => { release = resolve; });
		const renderer = await renderRoot("ios");
		try {
			expect(renderer.toJSON()).toBeNull();
			await act(async () => { release(); await boardSections.gate; });
			expect(renderer.toJSON()).not.toBeNull();
		} finally {
			boardSections.gate = undefined;
			act(() => renderer.unmount());
		}
	});

	it("keeps the splash up when theme hydrates synchronously but saved folds do not", async () => {
		let release = () => {};
		themeStore.sync = { preference: "system", style: "orchestrate" };
		boardSections.gate = new Promise((resolve) => { release = resolve; });
		const renderer = await renderRoot("ios");
		try {
			expect(renderer.toJSON()).toBeNull();
			await act(async () => { release(); await boardSections.gate; });
			expect(renderer.toJSON()).not.toBeNull();
		} finally {
			themeStore.sync = null;
			boardSections.gate = undefined;
			act(() => renderer.unmount());
		}
	});
});

describe("root stack", () => {
	// A cold start on a deep link or a notification tap lands with the board
	// under it, so the system back button has somewhere to go.
	it("opens every route above the board", () => {
		expect(unstable_settings).toEqual({ anchor: "(tabs)" });
	});

	// iOS lists the pages under the current one by title in the back button's
	// long-press menu. A route that hides its header still lands there, and
	// without a title it shows as its file name: "(tabs)", "project/[id]".
	it("names every page that hides its header", async () => {
		const renderer = await renderRoot("ios");
		try {
			const options = (name: string, route: object = { name }) => {
				const value = renderer.root.findByProps({ name }).props.options;
				return typeof value === "function" ? value({ route }) : value;
			};
			const board = (index: number) => ({ name: "(tabs)", state: { index, routes: [{ name: "(workers)" }, { name: "(projects)" }] } });
			expect(options("(tabs)").title).toBe("Workers");
			expect(options("(tabs)", board(0)).title).toBe("Workers");
			expect(options("(tabs)", board(1)).title).toBe("Projects");
			expect(options("(tabs)").headerShown).toBe(false);
			// The pair page's back button, pushed from onboarding.
			expect(options("onboarding")).toMatchObject({ title: "Welcome", headerShown: false });
		} finally {
			act(() => renderer.unmount());
		}
	});

	// Pages keep clear of the cover screen's side bars through the stack's
	// options; a page holding a navigator of its own leaves that to its stack,
	// so the tab bar keeps the column iOS gives it.
	it("insets the sides of every page but a navigator's host on iOS", async () => {
		const renderer = await renderRoot("ios");
		try {
			const sides = (inset: boolean) => ({ unstable_safeAreaEdges: { left: inset, right: inset } });
			expect(renderer.root.findByType("Stack" as never).props.screenOptions.unstable_nativeProps).toEqual(sides(true));
			for (const name of ["(tabs)", "settings", "notifications", "prs"]) {
				const value = renderer.root.findByProps({ name }).props.options;
				const options = typeof value === "function" ? value({ route: { name } }) : value;
				expect(options.unstable_nativeProps).toEqual(sides(false));
			}
			for (const name of pushedPages) expect(renderer.root.findByProps({ name }).props.options).not.toHaveProperty("unstable_nativeProps");
		} finally {
			act(() => renderer.unmount());
		}
	});

	// iOS bars a picker sheet natively from the start, in the grouped colour of
	// the list under it; Android keeps the title in the sheet's body.
	it.each(["ios", "android"])("titles the picker sheets in a native bar only on iOS, on %s", async (platform) => {
		const renderer = await renderRoot(platform);
		try {
			for (const [name, title] of [["sheets/agent", "Agent"], ["sheets/model", "Model"]]) {
				expect(renderer.root.findByProps({ name }).props.options).toMatchObject({ presentation: "formSheet", title, headerShown: platform === "ios" });
			}
		} finally {
			act(() => renderer.unmount());
		}
	});

	// SDK 58 builds let each native screen choose the status bar, so iOS ignores
	// <StatusBar>: without a style here the clock drew black on a dark board when
	// the phone itself was light.
	it.each(["ios", "android"])("sets the status bar on the screens only on iOS, on %s", async (platform) => {
		const renderer = await renderRoot(platform);
		try {
			const bar = renderer.root.findByType("StatusBar" as never).props.style;
			const screenOptions = renderer.root.findByType("Stack" as never).props.screenOptions;
			if (platform === "ios") {
				expect(["light", "dark"]).toContain(bar);
				expect(screenOptions.statusBarStyle).toBe(bar);
			} else {
				expect(screenOptions).not.toHaveProperty("statusBarStyle");
			}
		} finally {
			act(() => renderer.unmount());
		}
	});

	it.each(["ios", "android"])("gives every pushed page the system back button and transition on %s", async (platform) => {
		const renderer = await renderRoot(platform);
		try {
			// iOS keeps UIKit's own push; Android slides in the same way rather
			// than running react-native-screens' near-instant default fade.
			const screenOptions = renderer.root.findByType("Stack" as never).props.screenOptions;
			if (platform === "android") expect(screenOptions.animation).toBe("ios_from_right");
			else expect(screenOptions).not.toHaveProperty("animation");
			for (const name of pushedPages) {
				const options = renderer.root.findByProps({ name }).props.options;
				expect(options).not.toHaveProperty("headerLeft");
				expect(options).not.toHaveProperty("unstable_headerLeftItems");
				expect(options).not.toHaveProperty("headerBackVisible");
				expect(options.headerShown).not.toBe(false);
			}
			// Titled before the page renames itself to the project.
			expect(renderer.root.findByProps({ name: "project/[id]" }).props.options.title).toBe("Project");
			// Settings, Notifications and Pull Requests are pages pushed over the
			// board on both platforms, each headed by its own stack's bar.
			for (const [name, title] of [["settings", "Settings"], ["notifications", "Notifications"], ["prs", "Pull Requests"]]) {
				const options = renderer.root.findByProps({ name }).props.options;
				expect(options).toMatchObject({ title, headerShown: false });
				for (const key of ["presentation", "animation", "gestureEnabled", "sheetAllowedDetents", "sheetGrabberVisible"]) expect(options).not.toHaveProperty(key);
			}
		} finally {
			act(() => renderer.unmount());
		}
	});
});
