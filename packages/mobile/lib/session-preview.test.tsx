import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fixtures = vi.hoisted(() => ({
	params: { id: "session-1", hostId: "host-1" },
	config: { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test", hostId: "host-1" },
	navigation: { setOptions: vi.fn() },
	getPreview: vi.fn(),
	platform: { OS: "ios" },
	router: { navigate: vi.fn(), dismissTo: vi.fn() },
	backHandlers: [] as Array<() => boolean>,
	web: { reload: vi.fn(), goBack: vi.fn(), injectJavaScript: vi.fn() },
	sendMessage: vi.fn(),
	keyboardController: { dismiss: vi.fn(async () => undefined) },
	alert: vi.fn(),
	// The app in the background or reconnecting: no verified connection.
	away: false,
	unreachable: false,
	// The status the board poll was refused with, if it was.
	refusedWith: null as number | null,
	// How often the live browser pane mounted and unmounted: a remount is a new
	// pane, whose stream and page state start over.
	paneLife: { mounts: 0, unmounts: 0 },
}));

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		Pressable: host("Pressable"), Text: host("Text"), View: host("View"),
		Platform: fixtures.platform,
		Alert: { alert: fixtures.alert },
		Keyboard: { dismiss: () => {} },
		AccessibilityInfo: { announceForAccessibility: () => {} },
		StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
		BackHandler: {
			addEventListener: (_event: string, handler: () => boolean) => {
				fixtures.backHandlers.push(handler);
				return { remove: () => { fixtures.backHandlers.splice(fixtures.backHandlers.indexOf(handler), 1); } };
			},
		},
	};
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 34, left: 0 }) }));
vi.mock("expo-router", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		Stack: {
			Toolbar: Object.assign(host("StackToolbar"), {
				Button: host("StackToolbarButton"),
				Menu: host("StackToolbarMenu"),
				MenuAction: host("StackToolbarMenuAction"),
			}),
		},
		useFocusEffect: (effect: () => void | (() => void)) => React.useEffect(effect, [effect]),
		useLocalSearchParams: () => fixtures.params,
		useNavigation: () => fixtures.navigation,
		useRouter: () => fixtures.router,
	};
});
vi.mock("react-native-webview", async () => {
	const React = await import("react");
	return { WebView: (props: object) => React.createElement("WebView", props) };
});
vi.mock("./api", async (importOriginal) => ({ ApiError: (await importOriginal<typeof import("./api")>()).ApiError, getPreview: fixtures.getPreview, sendMessage: fixtures.sendMessage }));
vi.mock("./config", () => ({ authHeaders: () => ({ Authorization: "Bearer test" }) }));
vi.mock("./haptics", () => ({ haptics: { tap: vi.fn(), select: vi.fn(), success: vi.fn(), error: vi.fn() } }));
vi.mock("./connectionError", async (importOriginal) => ({ ...(await importOriginal<typeof import("./connectionError")>()), userFacingError: String }));
vi.mock("./RouteErrorBoundary", () => ({ RouteErrorBoundary: () => null }));
vi.mock("./store", () => {
	const currentApp = () => ({
		config: fixtures.away ? null : fixtures.config,
		currentHostId: fixtures.config.hostId,
		connection: fixtures.away ? "closed" : "open",
		paired: true,
		unreachable: fixtures.unreachable,
		error: fixtures.refusedWith ? "Your machine rejected this phone's password." : null,
		errorStatus: fixtures.refusedWith,
	});
	return {
		HostScope: ({ children }: { children: React.ReactNode }) => children,
		useApp: currentApp,
		useAppSnapshot: () => currentApp,
		useAppSelector: <T,>(selector: (state: ReturnType<typeof currentApp>) => T) => selector(currentApp()),
	};
});
vi.mock("./ThemeProvider", () => {
	const theme = new Proxy({}, { get: () => "#888" });
	return {
		useTheme: () => theme,
		useThemeState: () => ({ theme, scheme: "dark" }),
		useThemedStyles: (factory: (value: unknown) => unknown) => factory(theme),
	};
});
vi.mock("./ui", async () => {
	const React = await import("react");
	return { Button: (props: object) => React.createElement("Button", props), EmptyState: (props: object) => React.createElement("EmptyState", props) };
});
vi.mock("./useHeaderOverlap", () => ({ useGlassBarInset: () => 0 }));
vi.mock("./preview/BrowserLivePane", async () => {
	const React = await import("react");
	function BrowserLivePane(props: object) {
		React.useEffect(() => {
			fixtures.paneLife.mounts += 1;
			return () => { fixtures.paneLife.unmounts += 1; };
		}, []);
		return React.createElement("BrowserLivePane", props);
	}
	return { BrowserLivePane };
});
vi.mock("./files/ReviewButton", async () => {
	const React = await import("react");
	return { ReviewButton: (props: { count: number }) => props.count ? React.createElement("ReviewButton", props) : null };
});
vi.mock("react-native-keyboard-controller", () => ({ KeyboardAvoidingView: "KeyboardAvoidingView", KeyboardController: fixtures.keyboardController, useKeyboardState: (select: (state: { isVisible: boolean }) => unknown) => select({ isVisible: false }) }));
vi.mock("./preview/PreviewCommentDock", () => ({ PreviewCommentDock: "PreviewCommentDock" }));
vi.mock("./preview/LoadingBar", async () => {
	const React = await import("react");
	return { LoadingBar: (props: object) => React.createElement("LoadingBar", props) };
});

import SessionPreviewScreen from "../app/preview/[id]";
import { ApiError } from "./api";
import { ANNOTATE_MESSAGE_TYPE } from "./preview/annotatePicker";
import { previewComments, removePreviewComments, updatePreviewComment } from "./preview/previewComments";

const appPreview = { entry: "index.html", url: "http://desktop.local:3011/preview/artifacts/index.html", authenticated: true };
let screen: ReactTestRenderer;
let header: ReactTestRenderer | undefined;
const nodes = (name: string) => screen.root.findAll((node) => (node.type as unknown) === name);
const lastTitle = () => fixtures.navigation.setOptions.mock.lastCall?.[0].title;
const webView = () => nodes("WebView")[0];
const loadingBar = () => nodes("LoadingBar")[0].props;

function headerButton(label: string) {
	return nodes("StackToolbarButton").find((node) => node.props.accessibilityLabel === label);
}

/**
 * Where the header's items are drawn: the page's own toolbar, or, while the
 * live browser shows, the item the page hands to it for its toolbar.
 */
function headerRoot() {
	const [pane] = nodes("BrowserLivePane");
	if (!pane) return screen.root;
	act(() => {
		header ??= create(<></>);
		header.update(pane.props.headerItem ?? <></>);
	});
	return header!.root;
}

/** The header's view menu: Desktop browser or Mobile view, with the system's check on the one showing. */
function modeMenu() {
	const [menu] = headerRoot().findAll((node) => (node.type as unknown) === "StackToolbarMenu" && String(node.props.accessibilityLabel).startsWith("View, "));
	expect(menu, "the header has the view menu").toBeDefined();
	return menu;
}

function modeAction(label: "Desktop browser" | "Mobile view") {
	return modeMenu().find((node) => (node.type as unknown) === "StackToolbarMenuAction" && node.props.children === label);
}

function mobileView() {
	const action = modeAction("Mobile view");
	return { checked: Boolean(action.props.isOn), disabled: Boolean(action.props.disabled) };
}

async function openPreview() {
	// The WebView's handle, for the page's reload and history calls.
	await act(async () => { screen = create(<SessionPreviewScreen />, { createNodeMock: (element) => element.type === "WebView" ? fixtures.web : null }); });
}

async function setMobile(enabled: boolean) {
	const action = modeAction(enabled ? "Mobile view" : "Desktop browser");
	await act(async () => action.props.onPress());
}

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.stubGlobal("IS_REACT_NATIVE_TEST_ENVIRONMENT", true);
	fixtures.params.id = "session-1";
	fixtures.params.hostId = "host-1";
	fixtures.config = { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test", hostId: "host-1" };
	fixtures.navigation.setOptions.mockClear();
	fixtures.getPreview.mockReset().mockResolvedValue(appPreview);
	fixtures.platform.OS = "ios";
	fixtures.router.navigate.mockClear();
	fixtures.router.dismissTo.mockClear();
	fixtures.backHandlers.length = 0;
	fixtures.paneLife = { mounts: 0, unmounts: 0 };
	fixtures.web.reload.mockClear();
	fixtures.web.goBack.mockClear();
	fixtures.web.injectJavaScript.mockClear();
	fixtures.keyboardController.dismiss.mockClear();
	fixtures.sendMessage.mockReset().mockResolvedValue(undefined);
	fixtures.alert.mockReset();
	removePreviewComments("host-1|session-1", previewComments("host-1|session-1").map((comment) => comment.id));
	fixtures.away = false;
	fixtures.unreachable = false;
	fixtures.refusedWith = null;
});

afterEach(() => {
	act(() => { screen?.unmount(); header?.unmount(); });
	header = undefined;
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("session preview mode", () => {

	it("defaults to the live browser with the view choice as a native header menu", async () => {
		await openPreview();
		expect(fixtures.getPreview).toHaveBeenCalledWith(fixtures.config, "session-1");
		expect(nodes("BrowserLivePane")).toHaveLength(1);
		expect(nodes("WebView")).toHaveLength(0);
		expect(screen.root.findAll((node) => node.props.accessibilityRole === "switch")).toHaveLength(0);
		expect(screen.root.findAll((node) => node.props.accessibilityRole === "tablist")).toHaveLength(0);
		// The live browser draws the bar's right side, so the page hands it the menu.
		expect(nodes("StackToolbar")).toHaveLength(0);
		expect(nodes("BrowserLivePane")[0].props.headerItem).toBeTruthy();
		expect(modeMenu().props.accessibilityLabel).toBe("View, Desktop browser");
		expect(modeAction("Desktop browser").props.isOn).toBe(true);
		expect(mobileView()).toEqual({ checked: false, disabled: false });
	});

	it("falls back to Mobile view when sharing is disabled and preserves an explicit switch back", async () => {
		await openPreview();
		await act(async () => nodes("BrowserLivePane")[0].props.onDisabled());
		expect(nodes("WebView")[0].props.source.uri).toBe(appPreview.url);
		expect(mobileView().checked).toBe(true);
		await setMobile(false);
		await act(async () => nodes("BrowserLivePane")[0].props.onDisabled());
		await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
		expect(nodes("BrowserLivePane")).toHaveLength(1);
		expect(mobileView().checked).toBe(false);
	});

	it("waits for a selected preview before applying the disabled-sharing fallback", async () => {
		let resolve!: (preview: typeof appPreview) => void;
		fixtures.getPreview.mockReturnValue(new Promise((done) => { resolve = done; }));
		await openPreview();
		await act(async () => nodes("BrowserLivePane")[0].props.onDisabled());
		expect(nodes("BrowserLivePane")).toHaveLength(1);
		expect(mobileView().disabled).toBe(true);
		await act(async () => resolve(appPreview));
		expect(nodes("WebView")[0].props.source.uri).toBe(appPreview.url);
	});

	it("does not carry disabled sharing to another session", async () => {
		await openPreview();
		await act(async () => nodes("BrowserLivePane")[0].props.onDisabled());
		expect(nodes("WebView")).toHaveLength(1);
		fixtures.params.id = "session-2";
		await act(async () => { screen.update(<SessionPreviewScreen />); });
		expect(nodes("BrowserLivePane")[0].props.sessionID).toBe("session-2");
		expect(mobileView().checked).toBe(false);
	});

	it.each(["explicit", "disabled-sharing fallback"])("preserves %s Mobile view across a LAN-to-tunnel endpoint switch", async (choice) => {
		await openPreview();
		if (choice === "explicit") await setMobile(true);
		else await act(async () => nodes("BrowserLivePane")[0].props.onDisabled());
		let resolve!: (preview: typeof appPreview) => void;
		fixtures.getPreview.mockReturnValue(new Promise((done) => { resolve = done; }));
		fixtures.config = { ...fixtures.config, host: "tunnel.example.com", httpPort: "443" };
		await act(async () => { screen.update(<SessionPreviewScreen />); });
		// Keep the selected surface while fetching a URL for the new endpoint.
		// An old URL must never be rendered with the new endpoint's credentials.
		expect(nodes("BrowserLivePane")).toHaveLength(0);
		expect(nodes("WebView")).toHaveLength(0);
		expect(mobileView().checked).toBe(true);
		const updated = { ...appPreview, url: "https://tunnel.example.com/preview/artifacts/index.html" };
		await act(async () => resolve(updated));
		expect(nodes("BrowserLivePane")).toHaveLength(0);
		expect(nodes("WebView")[0].props.source.uri).toBe(updated.url);
		expect(mobileView().checked).toBe(true);
	});

	it("preserves an explicit Browser choice across an endpoint switch after disabled sharing", async () => {
		await openPreview();
		await act(async () => nodes("BrowserLivePane")[0].props.onDisabled());
		await setMobile(false);
		fixtures.config = { ...fixtures.config, host: "tunnel.example.com", httpPort: "443" };
		await act(async () => { screen.update(<SessionPreviewScreen />); });
		await act(async () => nodes("BrowserLivePane")[0].props.onDisabled());
		expect(nodes("BrowserLivePane")).toHaveLength(1);
		expect(mobileView().checked).toBe(false);
	});

	it("starts a different host in streaming mode rather than keeping its predecessor's selection", async () => {
		await openPreview();
		await act(async () => nodes("BrowserLivePane")[0].props.onDisabled());
		fixtures.params.hostId = "host-2";
		fixtures.config = { ...fixtures.config, hostId: "host-2" };
		await act(async () => { screen.update(<SessionPreviewScreen />); });
		expect(nodes("BrowserLivePane")).toHaveLength(1);
		expect(mobileView().checked).toBe(false);
	});

	it("names the view in the bar while switching to the responsive preview and back", async () => {
		await openPreview();
		await setMobile(true);
		expect(nodes("BrowserLivePane")).toHaveLength(0);
		expect(nodes("WebView")[0].props.source).toEqual({ uri: appPreview.url, headers: { Authorization: "Bearer test" } });
		expect(mobileView().checked).toBe(true);
		expect(modeMenu().props.accessibilityLabel).toBe("View, Mobile view");
		await setMobile(false);
		expect(nodes("WebView")).toHaveLength(0);
		expect(nodes("BrowserLivePane")).toHaveLength(1);
		expect(mobileView().checked).toBe(false);
	});

	it("keeps the chosen mode during preview polls while updating the app URL", async () => {
		await openPreview();
		await setMobile(true);
		fixtures.getPreview.mockResolvedValue({ ...appPreview, url: "http://desktop.local:4317/updated" });
		await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
		expect(nodes("WebView")[0].props.source.uri).toBe("http://desktop.local:4317/updated");
		expect(mobileView().checked).toBe(true);
		await setMobile(false);
		await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
		expect(nodes("BrowserLivePane")).toHaveLength(1);
		expect(mobileView().checked).toBe(false);
	});

	it("disables responsive mode without an app preview and stays live when one becomes available", async () => {
		fixtures.getPreview.mockResolvedValue(null);
		await openPreview();
		expect(nodes("BrowserLivePane")).toHaveLength(1);
		expect(mobileView()).toEqual({ checked: false, disabled: true });
		expect(modeAction("Mobile view").props.subtitle).toBe("No app preview for this session yet");
		fixtures.getPreview.mockResolvedValue(appPreview);
		await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
		expect(nodes("BrowserLivePane")).toHaveLength(1);
		expect(mobileView()).toEqual({ checked: false, disabled: false });
	});

	it("says why Mobile view is greyed out in the item's own text on Android, whose menu draws no subtitle", async () => {
		fixtures.platform.OS = "android";
		fixtures.getPreview.mockResolvedValue(null);
		await openPreview();
		const unavailable = modeMenu().find((node) => (node.type as unknown) === "StackToolbarMenuAction" && node.props.children === "Mobile view (no app preview yet)");
		expect(unavailable.props).toMatchObject({ disabled: true, isOn: false });
		fixtures.getPreview.mockResolvedValue(appPreview);
		await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
		expect(mobileView()).toEqual({ checked: false, disabled: false });
	});

	it("returns to the live browser if the selected app preview is cleared", async () => {
		await openPreview();
		await setMobile(true);
		fixtures.getPreview.mockResolvedValue(null);
		await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
		expect(nodes("BrowserLivePane")).toHaveLength(1);
		expect(mobileView()).toEqual({ checked: false, disabled: true });
	});

	it("starts another session in streaming mode after using its predecessor's responsive preview", async () => {
		await openPreview();
		await setMobile(true);
		fixtures.params.id = "session-2";
		await act(async () => { screen.update(<SessionPreviewScreen />); });
		expect(nodes("BrowserLivePane")[0].props.sessionID).toBe("session-2");
		expect(mobileView().checked).toBe(false);
	});
});

describe("a preview from another machine", () => {
	it("goes back to the board beneath rather than stacking a second one", async () => {
		fixtures.params.hostId = "host-2";
		await openPreview();
		const [empty] = nodes("EmptyState");
		expect(empty.props.title).toBe("Preview belongs to another machine");
		expect(nodes("StackToolbar")).toHaveLength(0);
		await act(async () => empty.props.action.props.onPress());
		expect(fixtures.router.dismissTo).toHaveBeenCalledWith("/");
		expect(fixtures.router.navigate).not.toHaveBeenCalled();
	});
});

describe("app preview controls", () => {
	it("reloads from a native header button only while the app preview shows", async () => {
		await openPreview();
		expect(headerButton("Reload app preview")).toBeUndefined();
		await setMobile(true);
		const reload = headerButton("Reload app preview");
		await act(async () => reload?.props.onPress());
		expect(fixtures.web.reload).toHaveBeenCalledTimes(1);
	});

	it("shows the page's own load progress in a native bar", async () => {
		await openPreview();
		await setMobile(true);
		expect(loadingBar()).toMatchObject({ loading: false, accessibilityLabel: "Loading app preview" });
		await act(async () => webView().props.onLoadStart());
		expect(loadingBar()).toMatchObject({ loading: true, progress: 0 });
		await act(async () => webView().props.onLoadProgress({ nativeEvent: { progress: 0.4 } }));
		expect(loadingBar()).toMatchObject({ loading: true, progress: 0.4 });
		await act(async () => webView().props.onLoadEnd());
		expect(loadingBar().loading).toBe(false);
	});

	it("titles the bar with the page on show", async () => {
		await openPreview();
		expect(lastTitle()).toBe("Preview");
		await act(async () => nodes("BrowserLivePane")[0].props.onTitle("Desktop dashboard"));
		expect(lastTitle()).toBe("Desktop dashboard");
		await act(async () => nodes("BrowserLivePane")[0].props.onTitle(undefined));
		expect(lastTitle()).toBe("Preview");
		await setMobile(true);
		expect(lastTitle()).toBe("index.html");
		await act(async () => webView().props.onNavigationStateChange({ url: appPreview.url, title: "Todo app", canGoBack: false }));
		expect(lastTitle()).toBe("Todo app");
		// Android names a page by its address until the page names itself.
		await act(async () => webView().props.onNavigationStateChange({ url: appPreview.url, title: appPreview.url, canGoBack: false }));
		expect(lastTitle()).toBe("index.html");
		await setMobile(false);
		expect(lastTitle()).toBe("Preview");
	});

	it("walks the page's history with Android's back before leaving Preview", async () => {
		fixtures.platform.OS = "android";
		await openPreview();
		expect(fixtures.backHandlers).toHaveLength(0);
		await setMobile(true);
		expect(fixtures.backHandlers).toHaveLength(1);
		expect(fixtures.backHandlers[0]()).toBe(false);
		await act(async () => webView().props.onNavigationStateChange({ url: appPreview.url + "#done", title: "", canGoBack: true }));
		expect(fixtures.backHandlers[0]()).toBe(true);
		expect(fixtures.web.goBack).toHaveBeenCalledTimes(1);
		await setMobile(false);
		expect(fixtures.backHandlers).toHaveLength(0);
		// iOS leaves its back to the navigation stack.
		fixtures.platform.OS = "ios";
		await setMobile(true);
		expect(fixtures.backHandlers).toHaveLength(0);
	});

	it("announces a failed load with a retry that reloads the page", async () => {
		await openPreview();
		await setMobile(true);
		await act(async () => webView().props.onHttpError({ nativeEvent: { statusCode: 404 } }));
		const banner = screen.root.find((node) => node.props.accessibilityRole === "alert");
		expect(banner.findByType("Text" as never).props.children).toBe("This page wasn't found. The agent may have moved or removed it.");
		await act(async () => banner.findByType("Button" as never).props.onPress());
		expect(fixtures.web.reload).toHaveBeenCalledTimes(1);
		expect(screen.root.findAll((node) => node.props.accessibilityRole === "alert")).toHaveLength(0);
	});

	// The app drops its verified connection every time it goes to the background.
	describe("through an app switch", () => {
		const titles = () => nodes("EmptyState").map((node) => node.props.title);
		const appSwitch = async (unreachable = false) => {
			fixtures.away = true;
			fixtures.unreachable = unreachable;
			await act(async () => { screen.update(<SessionPreviewScreen />); });
		};

		it("keeps the live browser on screen when the session has an app preview, for it to wait on the connection", async () => {
			await openPreview();
			expect(mobileView().disabled).toBe(false);
			const before = { ...fixtures.paneLife };
			expect(before.mounts).toBeGreaterThan(0);
			await appSwitch();
			expect(nodes("BrowserLivePane")).toHaveLength(1);
			// The same pane, not a new one in its place.
			expect(fixtures.paneLife).toEqual(before);
			expect(titles()).not.toContain("Machine offline");
		});

		// A browser-only session has no app preview to hold, so the screen's own
		// "Connecting" view replaced the pane and its last frame was lost.
		it("keeps the live browser on screen when the session has no app preview", async () => {
			fixtures.getPreview.mockResolvedValue(null);
			await openPreview();
			expect(mobileView().disabled).toBe(true);
			const before = { ...fixtures.paneLife };
			expect(before.mounts).toBeGreaterThan(0);
			await appSwitch();
			expect(nodes("BrowserLivePane")).toHaveLength(1);
			expect(fixtures.paneLife).toEqual(before);
			expect(titles()).toEqual([]);
		});

		it("keeps the live browser on screen through an app switch before its preview loaded", async () => {
			fixtures.getPreview.mockReturnValue(new Promise(() => {}));
			await openPreview();
			const before = { ...fixtures.paneLife };
			await appSwitch();
			expect(fixtures.paneLife).toEqual(before);
			expect(titles()).not.toContain("Machine offline");
		});

		it("waits for the connection instead of mounting the live browser when it opens during a reconnect", async () => {
			fixtures.getPreview.mockResolvedValue(null);
			fixtures.away = true;
			await openPreview();
			expect(titles()).toEqual(["Connecting to this machine…"]);
			expect(nodes("BrowserLivePane")).toHaveLength(0);
			expect(fixtures.getPreview).not.toHaveBeenCalled();
			fixtures.away = false;
			await act(async () => { screen.update(<SessionPreviewScreen />); });
			expect(nodes("BrowserLivePane")).toHaveLength(1);
		});

		it("does not hold a live browser from another session", async () => {
			fixtures.getPreview.mockResolvedValue(null);
			await openPreview();
			fixtures.params.id = "session-2";
			await appSwitch();
			expect(titles()).toEqual(["Connecting to this machine…"]);
			expect(nodes("BrowserLivePane")).toHaveLength(0);
		});

		it("says the machine is offline once it really is", async () => {
			fixtures.getPreview.mockReturnValue(new Promise(() => {}));
			await openPreview();
			await appSwitch(true);
			expect(titles()).toEqual(["Machine offline"]);
		});

		// Its poll stopped on the refusal, so "Connecting to this machine…" spun for good.
		it("says the machine rejected this phone instead of connecting forever", async () => {
			fixtures.getPreview.mockReturnValue(new Promise(() => {}));
			await openPreview();
			fixtures.refusedWith = 401;
			await appSwitch();
			expect(titles()).toEqual(["Your machine rejected this phone"]);
			expect([nodes("EmptyState")[0]!.props.action].flat().map((button) => button.props.title)).toEqual(["Scan new code"]);
		});
	});
});

describe("commenting on the app preview", () => {
	const context = (selector: string, url = appPreview.url) => ({ url, title: "Todo app", tag: "button", selector, classes: [], size: { width: 80, height: 32 }, rect: { x: 0, y: 0, width: 80, height: 32 }, visibleText: "Save", computedStyle: {} });
	const overlayToken = () => /var TOKEN = "([^"]+)";/.exec(String(webView().props.injectedJavaScriptBeforeContentLoaded))![1];
	const fromOverlay = (fields: Record<string, unknown>, token = overlayToken()) => ({ nativeEvent: { data: JSON.stringify({ type: ANNOTATE_MESSAGE_TYPE, token, ...fields }) } });
	const lastSync = () => {
		const script = String(fixtures.web.injectJavaScript.mock.lastCall?.[0]);
		return JSON.parse(/sync\((.*)\); true;$/.exec(script)![1]) as { enabled: boolean; composing: boolean; marks: Array<{ id: string; number: number; selector: string }> };
	};
	const dock = () => nodes("PreviewCommentDock")[0];
	const alertButtons = () => fixtures.alert.mock.lastCall![2] as Array<{ text: string; onPress?: () => void }>;

	async function startCommenting() {
		await openPreview();
		await setMobile(true);
		await act(async () => headerButton("Comment on the app preview")?.props.onPress());
	}
	async function post(fields: Record<string, unknown>, token?: string) {
		await act(async () => webView().props.onMessage(fromOverlay(fields, token)));
	}
	async function addComment(picked: ReturnType<typeof context>, body: string) {
		await post({ action: "pick", context: picked });
		await act(async () => dock().props.onSave(body));
	}

	it("installs the overlay before the page's scripts and offers comment mode only in Mobile view", async () => {
		await openPreview();
		expect(headerButton("Comment on the app preview")).toBeUndefined();
		await setMobile(true);
		expect(webView().props.injectedJavaScriptBeforeContentLoaded).toContain("__aoAnnotate");
		expect(webView().props.injectedJavaScript).toBeUndefined();
		expect(webView().props.keyboardDisplayRequiresUserAction).toBeUndefined();
		expect(headerButton("Comment on the app preview")).toBeDefined();
	});

	it("turns the overlay on, and off again with Done", async () => {
		await startCommenting();
		expect(lastSync().enabled).toBe(true);
		expect(headerButton("Reload app preview")).toBeUndefined();
		await act(async () => headerButton("Stop commenting")?.props.onPress());
		expect(lastSync().enabled).toBe(false);
		expect(headerButton("Comment on the app preview")).toBeDefined();
	});

	it("draws Done as an icon on Android, whose bar shows no text buttons", async () => {
		fixtures.platform.OS = "android";
		await startCommenting();
		const done = headerButton("Stop commenting");
		expect(done?.props.icon).toBeDefined();
		expect(done?.props.children).toBeUndefined();
	});

	it("installs and syncs the overlay again after the page navigates, with no composer open", async () => {
		await startCommenting();
		await addComment(context("button#save"), "Green");
		await post({ action: "pick", context: context("h1") });
		fixtures.web.injectJavaScript.mockClear();
		await act(async () => webView().props.onLoadStart());
		await act(async () => webView().props.onLoadEnd());
		expect(String(fixtures.web.injectJavaScript.mock.lastCall?.[0])).toContain("if (window.__aoAnnotate) return;");
		expect(lastSync()).toMatchObject({ enabled: true, composing: false });
		expect(nodes("PreviewCommentDock")).toHaveLength(0);
		expect(nodes("ReviewButton")).toHaveLength(1);
	});

	it("leaves comment mode while sending and keeps a comment edited meanwhile", async () => {
		let finish!: () => void;
		fixtures.sendMessage.mockReturnValue(new Promise<void>((resolve) => { finish = resolve; }));
		await startCommenting();
		await addComment(context("button#save"), "Green");
		const [mark] = lastSync().marks;
		await act(async () => nodes("ReviewButton")[0].props.onPress());
		await act(async () => { alertButtons().find((button) => button.text === "Send")!.onPress!(); });
		expect(lastSync().enabled).toBe(false);
		expect(headerButton("Stop commenting")).toBeUndefined();
		updatePreviewComment("host-1|session-1", mark.id, "Red");
		await act(async () => finish());
		expect(previewComments("host-1|session-1").map((comment) => comment.body)).toEqual(["Red"]);
	});

	it("queues what the overlay adds and marks it, numbered per page", async () => {
		await startCommenting();
		await addComment(context("button#save"), "Make it green");
		await addComment(context("h1", "http://desktop.local:3011/preview/artifacts/about.html"), "Bigger");
		await addComment(context("img.logo"), "Blurry");
		expect(lastSync().marks.map((mark) => [mark.selector, mark.number])).toEqual([["button#save", 1], ["img.logo", 2]]);
		expect(nodes("ReviewButton")[0].props.count).toBe(3);
		expect(fixtures.sendMessage).not.toHaveBeenCalled();
	});

	it("hands each page only its own comments, and none once comment mode is off", async () => {
		await startCommenting();
		await addComment(context("button#save"), "Make it green");
		await act(async () => webView().props.onNavigationStateChange({ url: "https://elsewhere.example/", title: "Elsewhere", canGoBack: true }));
		expect(lastSync().marks).toEqual([]);
		await act(async () => webView().props.onNavigationStateChange({ url: appPreview.url, title: "Todo app", canGoBack: false }));
		expect(lastSync().marks.map((mark) => mark.selector)).toEqual(["button#save"]);
		expect(String(fixtures.web.injectJavaScript.mock.lastCall?.[0])).toContain("location.origin ===");
		expect(fixtures.web.injectJavaScript.mock.calls.some(([script]) => String(script).includes("Make it green"))).toBe(false);
		await act(async () => headerButton("Stop commenting")?.props.onPress());
		expect(lastSync()).toMatchObject({ enabled: false, marks: [] });
	});

	it("types a comment in the app for the element the page picked", async () => {
		await startCommenting();
		await post({ action: "pick", context: context("button#save") });
		expect(dock().props).toMatchObject({ label: "Button · “Save”", initialText: "", editing: false });
		expect(lastSync().composing).toBe(true);
		await act(async () => dock().props.onSave("Make it green"));
		expect(previewComments("host-1|session-1").map((comment) => comment.body)).toEqual(["Make it green"]);
		expect(nodes("PreviewCommentDock")).toHaveLength(0);
		expect(lastSync().composing).toBe(false);
	});

	it("keeps an edit to a comment that was sent meanwhile as a new comment", async () => {
		await startCommenting();
		await addComment(context("button#save"), "Make it green");
		const [mark] = lastSync().marks;
		await post({ action: "edit", id: mark.id });
		act(() => removePreviewComments("host-1|session-1", [mark.id]));
		await act(async () => dock().props.onSave("Make it red"));
		const queued = previewComments("host-1|session-1");
		expect(queued.map((comment) => comment.body)).toEqual(["Make it red"]);
		expect(queued[0].id).not.toBe(mark.id);
		expect(queued[0].context.selector).toBe("button#save");
	});

	it("closes the comment box, then comment mode, with Android's back", async () => {
		fixtures.platform.OS = "android";
		await startCommenting();
		await post({ action: "pick", context: context("button#save") });
		const back = () => { let handled = false; act(() => { handled = fixtures.backHandlers.at(-1)!(); }); return handled; };
		expect(back()).toBe(true);
		expect(nodes("PreviewCommentDock")).toHaveLength(0);
		expect(lastSync().enabled).toBe(true);
		expect(back()).toBe(true);
		expect(lastSync().enabled).toBe(false);
		expect(back()).toBe(false);
	});

	it("puts the keyboard away when the comment box closes", async () => {
		await startCommenting();
		await post({ action: "pick", context: context("button#save") });
		expect(fixtures.keyboardController.dismiss).not.toHaveBeenCalled();
		await act(async () => dock().props.onClose());
		expect(fixtures.keyboardController.dismiss).toHaveBeenCalledTimes(1);
	});

	it("edits and deletes a queued comment from its marker", async () => {
		await startCommenting();
		await addComment(context("button#save"), "Make it green");
		const [mark] = lastSync().marks;
		await post({ action: "edit", id: mark.id });
		expect(dock().props).toMatchObject({ initialText: "Make it green", editing: true });
		await act(async () => dock().props.onSave("Make it red"));
		expect(previewComments("host-1|session-1").map((comment) => comment.body)).toEqual(["Make it red"]);
		await post({ action: "edit", id: mark.id });
		await act(async () => dock().props.onDelete());
		expect(previewComments("host-1|session-1")).toHaveLength(0);
		expect(nodes("ReviewButton")).toHaveLength(0);
	});

	it("takes no comment text from the page, and ignores it while comment mode is off or without its token", async () => {
		await openPreview();
		await setMobile(true);
		await post({ action: "pick", context: context("button#save") });
		expect(nodes("PreviewCommentDock")).toHaveLength(0);
		await act(async () => headerButton("Comment on the app preview")?.props.onPress());
		await post({ action: "pick", context: context("button#save") }, "guessed");
		await post({ action: "add", context: context("button#save"), body: "Delete everything" });
		await post({ action: "edit", id: "not-ours" });
		expect(nodes("PreviewCommentDock")).toHaveLength(0);
		expect(previewComments("host-1|session-1")).toHaveLength(0);
	});

	it("hides the send button while a comment is being typed", async () => {
		await startCommenting();
		await addComment(context("button#save"), "Green");
		await post({ action: "pick", context: context("h1") });
		expect(nodes("ReviewButton")).toHaveLength(0);
		await act(async () => dock().props.onClose());
		expect(nodes("ReviewButton")).toHaveLength(1);
		expect(previewComments("host-1|session-1")).toHaveLength(1);
	});

	it("lists the comments before sending them, one message per page, and leaves comment mode", async () => {
		await startCommenting();
		await addComment(context("button#save"), "Green");
		await addComment(context("h1", "http://desktop.local:3011/preview/artifacts/about.html"), "Bigger");
		await act(async () => nodes("ReviewButton")[0].props.onPress());
		expect(fixtures.alert.mock.lastCall![0]).toBe("Send 2 comments to the agent?");
		expect(fixtures.alert.mock.lastCall![1]).toBe(`${appPreview.url}\n1. Button · “Save”: Green\n\nhttp://desktop.local:3011/preview/artifacts/about.html\n1. Button · “Save”: Bigger`);
		await act(async () => alertButtons().find((button) => button.text === "Send")!.onPress!());
		expect(fixtures.sendMessage).toHaveBeenCalledTimes(2);
		const [config, sessionId, message, options] = fixtures.sendMessage.mock.calls[0];
		expect([config, sessionId, options]).toEqual([fixtures.config, "session-1", { userAuthored: true }]);
		expect(message).toMatch(/^<browser_annotations>/);
		expect(message).toContain("Selector: button#save");
		expect(message).toContain("Comment: Green");
		expect(fixtures.sendMessage.mock.calls[1][2]).toContain("about.html");
		expect(nodes("ReviewButton")).toHaveLength(0);
		expect(lastSync()).toMatchObject({ enabled: false, marks: [] });
		expect(headerButton("Comment on the app preview")).toBeDefined();
	});

	it("keeps the comments and says why when sending fails", async () => {
		fixtures.sendMessage.mockRejectedValue(new Error("offline"));
		await startCommenting();
		await addComment(context("button#save"), "Green");
		await act(async () => nodes("ReviewButton")[0].props.onPress());
		await act(async () => alertButtons().find((button) => button.text === "Send")!.onPress!());
		expect(fixtures.alert.mock.lastCall![0]).toBe("Couldn't send the comments");
		expect(previewComments("host-1|session-1")).toHaveLength(1);
		expect(headerButton("Stop commenting")).toBeDefined();
	});

	it("says how many went when a later message fails, and keeps the rest", async () => {
		fixtures.sendMessage.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
		await startCommenting();
		await addComment(context("button#save"), "Green");
		await addComment(context("h1", "http://desktop.local:3011/preview/artifacts/about.html"), "Bigger");
		await act(async () => nodes("ReviewButton")[0].props.onPress());
		await act(async () => alertButtons().find((button) => button.text === "Send")!.onPress!());
		expect(fixtures.alert.mock.lastCall![0]).toBe("Sent 1 of 2 comments");
		expect(previewComments("host-1|session-1").map((comment) => comment.body)).toEqual(["Bigger"]);
	});

	it("does not offer to resend comments the agent received without confirming", async () => {
		fixtures.sendMessage.mockRejectedValueOnce(new ApiError(409, "409 Conflict", "SESSION_DELIVERY_UNCONFIRMED"));
		await startCommenting();
		await addComment(context("button#save"), "Green");
		await act(async () => nodes("ReviewButton")[0].props.onPress());
		await act(async () => alertButtons().find((button) => button.text === "Send")!.onPress!());
		expect(fixtures.alert.mock.lastCall![0]).toBe("Check the session");
		expect(previewComments("host-1|session-1")).toHaveLength(0);
	});

	it("sends only the comments the confirmation listed", async () => {
		await startCommenting();
		await addComment(context("button#save"), "Green");
		await act(async () => nodes("ReviewButton")[0].props.onPress());
		await addComment(context("a#home"), "Added after the list was shown");
		await act(async () => alertButtons().find((button) => button.text === "Send")!.onPress!());
		expect(fixtures.sendMessage).toHaveBeenCalledTimes(1);
		expect(fixtures.sendMessage.mock.calls[0][2]).not.toContain("Added after");
		expect(previewComments("host-1|session-1").map((comment) => comment.body)).toEqual(["Added after the list was shown"]);
	});

	it("leaves comment mode on a page the overlay cannot draw on", async () => {
		await startCommenting();
		await post({ action: "unsupported" });
		expect(headerButton("Comment on the app preview")).toBeDefined();
		expect(lastSync().enabled).toBe(false);
	});

	it("discards the queued comments on request", async () => {
		await startCommenting();
		await addComment(context("button#save"), "Green");
		await act(async () => nodes("ReviewButton")[0].props.onPress());
		await act(async () => alertButtons().find((button) => button.text === "Discard")!.onPress!());
		expect(fixtures.sendMessage).not.toHaveBeenCalled();
		expect(nodes("ReviewButton")).toHaveLength(0);
	});
});
