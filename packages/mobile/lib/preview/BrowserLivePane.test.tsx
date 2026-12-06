import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserLiveState } from "../browserLive";
import type { BrowserCapabilities, BrowserTransport } from "../browserTransport";

type Handlers = {
	onStatus(status: "connecting" | "open" | "closed" | "error", message?: string): void;
	onState(state: BrowserLiveState): void;
	onFrame(frame: { sequence: bigint; capturedAtMs: bigint; width: number; height: number; jpeg: ArrayBuffer }): void;
	onDisabled?(reason?: string): void;
};

const fixtures = vi.hoisted(() => ({
	config: { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test" } as { host: string; httpPort: string; muxPort: string; password: string } | null,
	paired: true as boolean | null,
	unreachable: false,
	// The board poll: closed with no failure is what an app switch leaves behind.
	connection: "closed",
	error: null as string | null,
	errorStatus: null as number | null,
	platform: { OS: "android" },
	clients: [] as Array<{ handlers: Handlers; sent: unknown[]; closed: boolean }>,
	networkType: "WIFI",
	appState: null as ((state: string) => void) | null,
	appStateNow: "active",
	network: null as ((state: { isConnected: boolean }) => void) | null,
}));

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		Image: host("Image"), View: host("View"), Text: host("Text"),
		AppState: { get currentState() { return fixtures.appStateNow; }, addEventListener: (_event: string, listener: (state: string) => void) => { fixtures.appState = listener; return { remove: () => { fixtures.appState = null; } }; } },
		Platform: fixtures.platform,
		StyleSheet: { create: (styles: unknown) => styles, absoluteFill: { position: "absolute", top: 0, right: 0, bottom: 0, left: 0 } },
	};
});
vi.mock("react-native-gesture-handler", async () => {
	const React = await import("react");
	// Each builder records what it was configured with, so a test can run the
	// gesture's callbacks as RNGH would.
	const builder = (kind: string) => {
		const config: Record<string, unknown> = { kind };
		const gesture: Record<string, unknown> = new Proxy(config, {
			get: (target, prop: string) => prop in target ? target[prop] : (value: unknown) => { target[prop] = value; return gesture; },
		});
		return gesture;
	};
	return {
		Gesture: { Tap: () => builder("tap"), Pan: () => builder("pan"), Pinch: () => builder("pinch"), Race: (...gestures: unknown[]) => ({ race: gestures }) },
		GestureDetector: ({ gesture, children }: { gesture: unknown; children: React.ReactNode }) => React.createElement("GestureDetector", { gesture }, children),
	};
});
vi.mock("react-native-reanimated", async () => {
	const React = await import("react");
	return {
		default: { View: ({ children, ...props }: { children?: React.ReactNode }) => React.createElement("AnimatedView", props, children) },
		useSharedValue: (initial: unknown) => React.useRef({ value: initial }).current,
		useAnimatedStyle: (style: () => unknown) => style(),
		withTiming: (value: unknown) => value,
	};
});
vi.mock("expo-network", () => {
	// The pane listens twice: for coming back online, and for the link's type.
	const listeners = new Set<(state: { isConnected: boolean; type?: string }) => void>();
	return {
		getNetworkStateAsync: async () => ({ isConnected: true, isInternetReachable: true, type: fixtures.networkType }),
		addNetworkStateListener: (listener: (state: { isConnected: boolean; type?: string }) => void) => {
			listeners.add(listener);
			fixtures.network = (state) => { for (const each of [...listeners]) each(state); };
			return { remove: () => { listeners.delete(listener); if (listeners.size === 0) fixtures.network = null; } };
		},
	};
});
vi.mock("react-native-worklets", () => ({ scheduleOnRN: (run: (...args: unknown[]) => void, ...args: unknown[]) => run(...args) }));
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
				Spacer: host("StackToolbarSpacer"),
			}),
		},
	};
});
vi.mock("../browserLive", () => ({
	LocalBrowserTransport: class {
		capabilities: { text: boolean; keys: boolean; viewport: boolean; quality: boolean; control: boolean; dialogs: boolean; fps?: boolean } = { text: true, keys: true, viewport: false, quality: false, control: false, dialogs: false };
		record: { handlers: Handlers; sent: unknown[]; closed: boolean } | null = null;
		connect(handlers: Handlers) {
			// Like the real transport, quality is taken once the desktop's state says so.
			const onState = (state: { capabilities?: { quality?: boolean } }) => {
				const quality = state.capabilities?.quality === true;
				this.capabilities = { ...this.capabilities, quality, fps: quality };
				(handlers.onState as (state: unknown) => void)(state);
			};
			this.record = { handlers: { ...handlers, onState } as Handlers, sent: [], closed: false };
			fixtures.clients.push(this.record);
			handlers.onStatus("connecting");
		}
		send(command: unknown) { this.record?.sent.push(command); }
		close() { if (this.record) this.record.closed = true; }
	},
}));
vi.mock("../store", () => ({ useApp: () => ({ config: fixtures.config, paired: fixtures.paired, unreachable: fixtures.unreachable, connection: fixtures.connection, error: fixtures.error, errorStatus: fixtures.errorStatus }) }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: (_target, name) => `theme.${String(name)}` });
	return { useTheme: () => theme, useThemedStyles: (factory: (value: unknown) => unknown) => factory(theme) };
});
vi.mock("../useReducedMotion", () => ({ useReducedMotion: () => false }));
vi.mock("../Toast", async () => {
	const React = await import("react");
	return { ToastHost: (props: object) => React.createElement("ToastHost", props) };
});
vi.mock("../ui", async () => {
	const React = await import("react");
	return {
		Button: (props: object) => React.createElement("Button", props),
		EmptyState: ({ action, ...props }: { action?: React.ReactNode }) => React.createElement("EmptyState", props, action),
	};
});
vi.mock("./LoadingBar", async () => {
	const React = await import("react");
	return { LoadingBar: (props: object) => React.createElement("LoadingBar", props) };
});
vi.mock("./OpenURLPrompt", async () => {
	const React = await import("react");
	return { OpenURLPrompt: (props: object) => React.createElement("OpenURLPrompt", props) };
});

import { BrowserLivePane } from "./BrowserLivePane";

const page: BrowserLiveState = {
	url: "http://localhost:3000/",
	title: "Todo app",
	loading: false,
	canGoBack: true,
	canGoForward: false,
	activeTabId: "t1",
	tabs: [
		{ id: "t1", title: "Todo app", url: "http://localhost:3000/", active: true },
		{ id: "t2", title: "", url: "http://localhost:6006/", active: false },
	],
	width: 1280,
	height: 800,
};

let screen: ReactTestRenderer;
const onTitle = vi.fn();
const headerItem = <span key="mode">view menu</span>;
const nodes = (name: string) => screen.root.findAll((node) => (node.type as unknown) === name);
const client = () => fixtures.clients.at(-1)!;
const sent = () => client().sent;

function bottomToolbar() {
	const [toolbar] = nodes("StackToolbar").filter((node) => node.props.placement === undefined);
	return toolbar;
}

function toolbarButton(label: string): ReactTestInstance {
	return bottomToolbar().find((node) => (node.type as unknown) === "StackToolbarButton" && node.props.accessibilityLabel === label);
}

function menuAction(within: ReactTestInstance, label: string): ReactTestInstance {
	return within.find((node) => (node.type as unknown) === "StackToolbarMenuAction" && node.props.children === label);
}

function tabsMenu() {
	return bottomToolbar().find((node) => (node.type as unknown) === "StackToolbarMenu" && String(node.props.accessibilityLabel).startsWith("Tabs"));
}

type GestureConfig = Record<string, ((...args: never[]) => void) | unknown>;
function gesture(kind: "tap" | "pan" | "pinch"): Record<string, (...args: unknown[]) => void> & GestureConfig {
	const race = nodes("GestureDetector")[0].props.gesture.race as GestureConfig[];
	return race.find((entry) => entry.kind === kind) as never;
}

async function render() {
	await act(async () => { screen = create(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
}

async function open(state: BrowserLiveState = page) {
	await act(async () => {
		client().handlers.onStatus("open");
		client().handlers.onState(state);
	});
}

/** A 1280×800 frame in a 390×600 viewport: fitted 390×243.75 at the top of 178.125. */
async function showFrame() {
	await act(async () => {
		nodes("View").find((node) => typeof node.props.onLayout === "function")!.props.onLayout({ nativeEvent: { layout: { width: 390, height: 600 } } });
		client().handlers.onFrame({ sequence: 1n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: Uint8Array.from([0xff, 0xd8, 0xff]).buffer });
	});
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.platform.OS = "android";
	fixtures.config = { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test" };
	fixtures.paired = true;
	fixtures.unreachable = false;
	fixtures.error = null;
	fixtures.errorStatus = null;
	fixtures.clients.length = 0;
	fixtures.networkType = "WIFI";
	fixtures.appStateNow = "active";
	onTitle.mockClear();
});

afterEach(() => {
	act(() => { screen?.unmount(); });
	vi.unstubAllGlobals();
});

describe("live browser controls", () => {
	it("disables the controls until the stream opens", async () => {
		await render();
		expect(toolbarButton("Back").props.disabled).toBe(true);
		expect(toolbarButton("Reload").props.disabled).toBe(true);
		expect(tabsMenu().props.disabled).toBe(true);
	});

	it("drives Back, Forward and Reload from the desktop's history state", async () => {
		await render();
		await open();
		expect(toolbarButton("Back").props.disabled).toBe(false);
		expect(toolbarButton("Forward").props.disabled).toBe(true);
		await act(async () => toolbarButton("Back").props.onPress());
		await act(async () => toolbarButton("Reload").props.onPress());
		expect(sent()).toEqual([
			{ type: "navigate", payload: { action: "back" } },
			{ type: "navigate", payload: { action: "reload" } },
		]);
	});

	it("turns Reload into Stop and shows progress while a page loads", async () => {
		await render();
		await open({ ...page, loading: true });
		expect(nodes("LoadingBar")[0].props).toMatchObject({ loading: true, accessibilityLabel: "Loading page" });
		await act(async () => toolbarButton("Stop loading").props.onPress());
		expect(sent()).toEqual([{ type: "navigate", payload: { action: "stop" } }]);
		await open();
		expect(nodes("LoadingBar")[0].props.loading).toBe(false);
	});

	it("lists the tabs with the showing one checked, and opens, switches and closes them", async () => {
		await render();
		await open();
		const menu = tabsMenu();
		expect(menuAction(menu, "Todo app").props.isOn).toBe(true);
		const storybook = menuAction(menu, "http://localhost:6006/");
		expect(storybook.props.isOn).toBe(false);
		await act(async () => storybook.props.onPress());
		await act(async () => menuAction(menu, "New tab").props.onPress());
		await act(async () => menuAction(menu, "Close this tab").props.onPress());
		expect(sent()).toEqual([
			{ type: "tab", payload: { action: "select", tabId: "t2" } },
			{ type: "tab", payload: { action: "new" } },
			{ type: "tab", payload: { action: "close", tabId: "t1" } },
		]);
	});

	it("names the showing tab in the menu's label, which TalkBack reads in place of the check", async () => {
		await render();
		await open({ ...page, activeTabId: "t2", tabs: page.tabs.map((tab) => ({ ...tab, active: tab.id === "t2" })) });
		expect(tabsMenu().props.accessibilityLabel).toBe("Tabs, 2 open, showing http://localhost:6006/");
		await open({ ...page, tabs: [] });
		expect(tabsMenu().props.accessibilityLabel).toBe("Tabs, 0 open");
	});

	it("opens an address typed into the system prompt", async () => {
		await render();
		await open();
		expect(nodes("OpenURLPrompt")[0].props.visible).toBe(false);
		await act(async () => menuAction(tabsMenu(), "Open URL…").props.onPress());
		const prompt = nodes("OpenURLPrompt")[0];
		expect(prompt.props.visible).toBe(true);
		await act(async () => {
			prompt.props.onDismiss();
			prompt.props.onSubmit("localhost:5173");
		});
		expect(nodes("OpenURLPrompt")[0].props.visible).toBe(false);
		expect(sent()).toEqual([{ type: "navigate", payload: { action: "open", url: "localhost:5173" } }]);
	});

	it("gives iOS the controls as one header menu, ended by the page's own item", async () => {
		fixtures.platform.OS = "ios";
		await render();
		await open();
		expect(bottomToolbar()).toBeUndefined();
		const [header] = nodes("StackToolbar").filter((node) => node.props.placement === "right");
		const menu = header.find((node) => (node.type as unknown) === "StackToolbarMenu" && node.props.accessibilityLabel === "Browser controls");
		expect(menuAction(menu, "Forward").props.disabled).toBe(true);
		expect(menuAction(menu, "Todo app").props.isOn).toBe(true);
		await act(async () => menuAction(menu, "Back").props.onPress());
		await act(async () => menuAction(menu, "Open URL…").props.onPress());
		expect(sent()).toEqual([{ type: "navigate", payload: { action: "back" } }]);
		expect(nodes("OpenURLPrompt")[0].props.visible).toBe(true);
		expect(header.findByType("span" as never).props.children).toBe("view menu");
	});

	it("titles the bar with the desktop's page while one shows", async () => {
		await render();
		expect(onTitle).toHaveBeenLastCalledWith(undefined);
		await open();
		expect(onTitle).toHaveBeenLastCalledWith("Todo app");
		await open({ ...page, url: "", title: "" });
		expect(onTitle).toHaveBeenLastCalledWith(undefined);
		await open();
		act(() => screen.unmount());
		expect(onTitle).toHaveBeenLastCalledWith(undefined);
	});
});

describe("live browser states", () => {
	it("shows a refused command as a toast and keeps the page up", async () => {
		await render();
		await open();
		await act(async () => client().handlers.onStatus("open", "Desktop browser control is active"));
		expect(nodes("ToastHost")[0].props.toast.current.text).toBe("Desktop browser control is active");
		expect(screen.root.findAll((node) => node.props.accessibilityRole === "alert")).toHaveLength(0);
	});

	it("announces a failed connection with a retry that reconnects", async () => {
		await render();
		await act(async () => client().handlers.onStatus("error", "Another phone is controlling this browser."));
		const alert = screen.root.find((node) => node.props.accessibilityRole === "alert");
		expect(alert.findByType("EmptyState" as never).props).toMatchObject({ title: "Couldn't connect to the browser", message: "Another phone is controlling this browser." });
		await act(async () => alert.findByType("Button" as never).props.onPress());
		expect(fixtures.clients).toHaveLength(2);
		// The failed stream is kept a moment for its probe; leaving the pane closes both.
		act(() => { screen.unmount(); });
		expect(fixtures.clients.every((record) => record.closed)).toBe(true);
		screen = create(<></>);
	});

	it("offers Open URL when nothing is open on the desktop", async () => {
		await render();
		await open({ ...page, url: "", title: "", tabs: [] });
		const empty = nodes("EmptyState")[0];
		expect(empty.props.title).toBe("Nothing is open in the desktop browser yet");
		await act(async () => empty.findByType("Button" as never).props.onPress());
		expect(nodes("OpenURLPrompt")[0].props.visible).toBe(true);
	});
});

describe("live browser without a verified connection", () => {
	const alerts = () => screen.root.findAll((node) => node.props.accessibilityRole === "alert");
	const alert = () => screen.root.find((node) => node.props.accessibilityRole === "alert");
	const rerender = () => act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });

	// Preview keeps this pane on screen through an app switch when the session
	// has an app preview. The app drops its verified connection every time it
	// goes to the background, which this pane read as never paired: the error
	// flashed on every return, into the app-switcher snapshot too.
	it("waits for the connection after an app switch instead of saying the phone isn't paired", async () => {
		await render();
		await open();
		fixtures.config = null;
		await rerender();
		expect(alerts()).toHaveLength(0);
		expect(nodes("EmptyState").map((node) => node.props.title)).toContain("Connecting to browser…");
		expect(fixtures.clients).toHaveLength(1);
		expect(fixtures.clients[0].closed).toBe(true);
		// Back on a verified connection: the stream opens again by itself.
		fixtures.config = { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test" };
		await rerender();
		expect(fixtures.clients).toHaveLength(2);
		expect(alerts()).toHaveLength(0);
	});

	// The last frame is kept through a reconnect so the page doesn't blank; the
	// "Connecting to browser…" cover hid it anyway until the new stream drew.
	it("keeps the last frame visible under a loading bar while the app reconnects", async () => {
		await render();
		await open();
		await showFrame();
		fixtures.config = null;
		await rerender();
		expect(nodes("Image")).toHaveLength(1);
		expect(nodes("EmptyState").map((node) => node.props.title)).not.toContain("Connecting to browser…");
		expect(nodes("LoadingBar")[0].props).toMatchObject({ loading: true, accessibilityLabel: "Reconnecting to the browser" });
		fixtures.config = { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test" };
		await rerender();
		// The new stream is connecting: still the old frame, still no cover.
		expect(nodes("EmptyState").map((node) => node.props.title)).not.toContain("Connecting to browser…");
		// Its socket opens before it draws: the bar stays until the first frame.
		await open();
		expect(nodes("LoadingBar")[0].props).toMatchObject({ loading: true, accessibilityLabel: "Reconnecting to the browser" });
		await showFrame();
		expect(nodes("LoadingBar")[0].props).toMatchObject({ loading: false, accessibilityLabel: "Loading page" });
	});

	it("does not show another session's last frame while the next session connects", async () => {
		await render();
		await open();
		await showFrame();
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-2" onTitle={onTitle} headerItem={headerItem} />); });
		expect(nodes("Image")).toHaveLength(0);
		expect(nodes("EmptyState").map((node) => node.props.title)).toContain("Connecting to browser…");
	});

	it("says the machine is offline once it really is", async () => {
		fixtures.config = null;
		fixtures.unreachable = true;
		await render();
		expect(alert().findByType("EmptyState" as never).props.message).toBe("This machine is offline. The browser connects once the app reconnects.");
		expect(fixtures.clients).toHaveLength(0);
	});

	// A password change or a removed device: the poll stopped on the refusal,
	// so waiting for the connection spun "Connecting to browser…" forever.
	it("says the machine rejected this phone in the board's words, without connecting", async () => {
		await render();
		await open();
		fixtures.config = null;
		fixtures.error = "Your machine rejected this phone's password.";
		fixtures.errorStatus = 401;
		await rerender();
		expect(nodes("EmptyState").map((node) => node.props.title)).not.toContain("Connecting to browser…");
		expect(alert().findByType("EmptyState" as never).props.message).toBe("Your machine rejected this phone. It was removed from that machine, or the password changed. Scan a new code there.");
		expect(fixtures.clients).toHaveLength(1);
		expect(fixtures.clients[0].closed).toBe(true);
		// Checking again asks nothing of the machine: no attempt toward its lockout.
		await act(async () => { alert().findByType("Button" as never).props.onPress(); });
		expect(fixtures.clients).toHaveLength(1);
	});

	it("still asks to pair a phone with no machine", async () => {
		fixtures.config = null;
		fixtures.paired = false;
		await render();
		expect(alert().findByType("EmptyState" as never).props.message).toBe("Pair this phone with the desktop app first.");
		expect(fixtures.clients).toHaveLength(0);
	});
});

describe("live browser gestures", () => {
	it("stays still until there is a frame to touch, and ignores a screen reader's activation", async () => {
		await render();
		await open();
		expect(gesture("tap").enabled).toBe(false);
		await showFrame();
		expect(gesture("tap").enabled).toBe(true);
		const frame = nodes("GestureDetector")[0].findByType("View" as never);
		expect(frame.props).toMatchObject({ accessible: true, accessibilityRole: "image", accessibilityLabel: "Desktop browser, Todo app" });
		// VoiceOver's double-tap is taken, so it isn't sent on as a click in the page's middle.
		await act(async () => frame.props.onAccessibilityTap());
		expect(sent()).toEqual([]);
	});

	// The pane stays on screen through an app switch, and so does the last
	// stream's frame. The desktop page may have moved meanwhile, so a tap on
	// that frame could click another control: it waits for the new stream's own.
	it("takes no taps on the last stream's frame until the new stream draws one", async () => {
		await render();
		await open();
		await showFrame();
		expect(gesture("tap").enabled).toBe(true);
		fixtures.config = null;
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
		fixtures.config = { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test" };
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
		expect(fixtures.clients).toHaveLength(2);
		await open();
		// The old frame still shows, but neither tap nor drag reaches the page.
		expect(nodes("Image")).toHaveLength(1);
		expect(gesture("tap").enabled).toBe(false);
		expect(gesture("pan").enabled).toBe(false);
		await showFrame();
		expect(gesture("tap").enabled).toBe(true);
		expect(gesture("pan").enabled).toBe(true);
	});

	it("after a reconnect, takes no taps until the new connection's own frame is on screen", async () => {
		await render();
		await open();
		await act(async () => { client().handlers.onFrame({ sequence: 1n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: Uint8Array.from([0xff, 0xd8, 0x01]).buffer }); });
		const oldLayer = nodes("Image")[0];
		await act(async () => { oldLayer.props.onLoad?.({}); });
		expect(gesture("tap").enabled).toBe(true);
		fixtures.config = null;
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
		fixtures.config = { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test" };
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
		await open();
		// The desktop page moved meanwhile: the new connection's frame differs.
		await act(async () => { client().handlers.onFrame({ sequence: 1n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: Uint8Array.from([0xff, 0xd8, 0x02]).buffer }); });
		// Still showing the old image while the new one decodes behind it.
		expect(gesture("tap").enabled).toBe(false);
		// A late load of the old connection's layer doesn't count.
		const stale = nodes("Image").find((image) => image.props.source.uri === oldLayer.props.source.uri)!;
		await act(async () => { stale.props.onLoad?.({}); });
		expect(gesture("tap").enabled).toBe(false);
		const fresh = nodes("Image").find((image) => image.props.source.uri !== oldLayer.props.source.uri)!;
		await act(async () => { fresh.props.onLoad?.({}); });
		expect(gesture("tap").enabled).toBe(true);
	});

	it("after a reconnect, a frame the back layer already shows decoded goes live at once (A, B, then A again)", async () => {
		await render();
		await open();
		const frame = (byte: number) => act(async () => { client().handlers.onFrame({ sequence: 1n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: Uint8Array.from([0xff, 0xd8, byte]).buffer }); });
		const load = (byte: number) => act(async () => { nodes("Image").find((image) => String(image.props.source.uri).endsWith(btoa(String.fromCharCode(0xff, 0xd8, byte))))!.props.onLoad?.({}); });
		await frame(1); await load(1);
		await frame(2); await load(2);
		fixtures.config = null;
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
		fixtures.config = { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test" };
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
		await open();
		// The new connection's first frame is A, already decoded behind B: no onLoad will come.
		await frame(1);
		expect(String(nodes("Image").at(-1)!.props.source.uri).endsWith(btoa(String.fromCharCode(0xff, 0xd8, 1)))).toBe(true);
		expect(gesture("tap").enabled).toBe(true);
	});

	it("a late load of a frame that a newer one replaced, or of an older connection's frame, doesn't bring it forward", async () => {
		await render();
		await open();
		const data = (byte: number) => `data:image/jpeg;base64,${btoa(String.fromCharCode(0xff, 0xd8, byte))}`;
		const frame = (byte: number) => act(async () => { client().handlers.onFrame({ sequence: 1n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: Uint8Array.from([0xff, 0xd8, byte]).buffer }); });
		const layerShowing = (byte: number) => nodes("Image").find((image) => image.props.source.uri === data(byte))!;
		await frame(1);
		await act(async () => { layerShowing(1).props.onLoad({ nativeEvent: { source: { uri: data(1) } } }); });
		// A2 starts loading behind; before it loads, a reconnect brings B, which replaces it there.
		await frame(2);
		const backLayer = layerShowing(2);
		fixtures.config = null;
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
		fixtures.config = { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test" };
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
		await open();
		await frame(3);
		// The old A2's load completes late on that layer: it must not promote B undecoded or enable input.
		await act(async () => { backLayer.props.onLoad({ nativeEvent: { source: { uri: data(2) } } }); });
		expect(nodes("Image").at(-1)!.props.source.uri).toBe(data(1));
		expect(gesture("tap").enabled).toBe(false);
		await act(async () => { layerShowing(3).props.onLoad({ nativeEvent: { source: { uri: data(3) } } }); });
		expect(nodes("Image").at(-1)!.props.source.uri).toBe(data(3));
		expect(gesture("tap").enabled).toBe(true);
	});

	it("clicks the page where a tap lands, and ignores the letterbox", async () => {
		await render();
		await open();
		await showFrame();
		await act(async () => gesture("tap").onEnd({ x: 195, y: 300 }, true));
		await act(async () => gesture("tap").onEnd({ x: 195, y: 20 }, true));
		await act(async () => gesture("tap").onEnd({ x: 195, y: 300 }, false));
		expect(sent()).toEqual([
			{ type: "input", payload: { kind: "pointer", phase: "down", x: 0.5, y: 0.5, button: "left" } },
			{ type: "input", payload: { kind: "pointer", phase: "up", x: 0.5, y: 0.5, button: "left" } },
		]);
	});

	it("scrolls with one finger and maps taps and drags through a pinch zoom", async () => {
		await render();
		await open();
		await showFrame();
		const fitted = 390 / 1280;
		await act(async () => gesture("pan").onChange({ changeX: 0, changeY: -30 }));
		expect(sent()).toEqual([{ type: "input", payload: { kind: "wheel", deltaX: 0, deltaY: -30 / fitted } }]);
		client().sent.length = 0;

		// Double the frame about the viewport's centre.
		await act(async () => {
			gesture("pinch").onStart({ focalX: 195, focalY: 300 });
			gesture("pinch").onUpdate({ focalX: 195, focalY: 300, scale: 2 });
			gesture("pinch").onEnd();
		});
		await act(async () => gesture("pan").onChange({ changeX: 0, changeY: -30 }));
		await act(async () => gesture("tap").onEnd({ x: 195 + 97.5, y: 300 }, true));
		expect(sent()[0]).toEqual({ type: "input", payload: { kind: "wheel", deltaX: 0, deltaY: -30 / (fitted * 2) } });
		expect(sent()[1]).toEqual({ type: "input", payload: { kind: "pointer", phase: "down", x: 0.625, y: 0.5, button: "left" } });
	});
});

describe("live browser quality", () => {
	const qualities = () => sent().filter((command) => (command as { type: string }).type === "quality").map((command) => (command as { payload: unknown }).payload);

	it("never sends quality to a desktop that does not say it takes it", async () => {
		await render();
		await open();
		await act(async () => { await Promise.resolve(); });
		expect(qualities()).toEqual([]);
	});

	it("asks a desktop that takes it for cellular's quality and frame rate", async () => {
		fixtures.networkType = "CELLULAR";
		await render();
		await act(async () => { await Promise.resolve(); });
		await open({ ...page, capabilities: { quality: true } });
		expect(qualities()).toEqual([{ quality: 50, maxFps: 15 }]);
	});

	it("steps the quality down when the stream uses more than the link's budget", async () => {
		vi.useFakeTimers();
		try {
			fixtures.networkType = "CELLULAR";
			await render();
			await act(async () => { await Promise.resolve(); });
			await open({ ...page, capabilities: { quality: true } });
			// 400 KB in the last second: over cellular's budget.
			await act(async () => {
				vi.advanceTimersByTime(1_500);
				for (let i = 0; i < 4; i++) client().handlers.onFrame({ sequence: BigInt(i + 1), capturedAtMs: 1n, width: 1280, height: 800, jpeg: new Uint8Array(102_400).fill(i).buffer });
				vi.advanceTimersByTime(500);
			});
			expect(qualities().at(-1)).toEqual({ quality: 40, maxFps: 15 });
			// Still over budget at the lowest quality: the desktop paces frames, so fewer.
			await act(async () => {
				vi.advanceTimersByTime(1_500);
				for (let i = 0; i < 4; i++) client().handlers.onFrame({ sequence: BigInt(i + 5), capturedAtMs: 1n, width: 1280, height: 800, jpeg: new Uint8Array(102_400).fill(i).buffer });
				vi.advanceTimersByTime(500);
			});
			expect(qualities().at(-1)).toEqual({ quality: 40, maxFps: 10 });
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("live browser frames", () => {
	const jpeg = (marker: number) => Uint8Array.from([0xff, 0xd8, 0xff, marker]).buffer;
	const source = () => nodes("Image")[0]?.props.source.uri as string | undefined;
	const encoded = (marker: number) => `data:image/jpeg;base64,${btoa(String.fromCharCode(0xff, 0xd8, 0xff, marker))}`;
	const sources = () => nodes("Image").map((node) => node.props.source.uri as string);
	const loadLayer = async (uri: string) => {
		const image = nodes("Image").find((node) => node.props.source.uri === uri)!;
		await act(async () => { image.props.onLoad({ nativeEvent: { source: { uri } } }); });
	};

	it("moves on when a frame repeats one whose image failed to load", async () => {
		await render();
		await open();
		await showFrame();
		const first = sources()[0]!;
		// The first image fails; the same frame comes again, then a new one.
		await act(async () => { nodes("Image").find((node) => node.props.source.uri === first)!.props.onError(); });
		await act(async () => { client().handlers.onFrame({ sequence: 2n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: Uint8Array.from([0xff, 0xd8, 0xff]).buffer }); });
		await act(async () => { client().handlers.onFrame({ sequence: 3n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: jpeg(3) }); });
		expect(sources()).toContain(encoded(3));
	});

	it("moves on when a frame is already decoded in the layer behind (A, B, A)", async () => {
		await render();
		await open();
		await showFrame();
		await loadLayer(sources()[0]!);
		const frame = async (marker: number) => act(async () => { client().handlers.onFrame({ sequence: BigInt(marker), capturedAtMs: 1n, width: 1280, height: 800, jpeg: jpeg(marker) }); });
		await frame(1);
		await loadLayer(encoded(1));
		await frame(2);
		await loadLayer(encoded(2));
		// A again: still decoded behind B, so no onLoad will come for it.
		await frame(1);
		await frame(3);
		expect(sources()).toContain(encoded(3));
	});


	it("shows only the newest frame once the one decoding is done, dropping those between", async () => {
		await render();
		await open();
		await showFrame();
		const first = source();
		await act(async () => {
			client().handlers.onFrame({ sequence: 2n, capturedAtMs: 2n, width: 1280, height: 800, jpeg: jpeg(2) });
			client().handlers.onFrame({ sequence: 3n, capturedAtMs: 3n, width: 1280, height: 800, jpeg: jpeg(3) });
		});
		// Still decoding the first: nothing replaces it yet.
		expect(source()).toBe(first);
		await act(async () => { nodes("Image")[0].props.onLoad(); });
		expect(source()).toBe(encoded(3));
		await act(async () => { nodes("Image")[0].props.onLoad(); });
		await act(async () => { client().handlers.onFrame({ sequence: 4n, capturedAtMs: 4n, width: 1280, height: 800, jpeg: jpeg(4) }); });
		// Idle again: the next frame shows at once.
		expect(source()).toBe(encoded(4));
	});

	it("keeps the new stream's frame waiting when the last stream's image loads late", async () => {
		vi.useFakeTimers();
		try {
			await render();
			await open();
			await showFrame();
			// The last stream's image, still loading when the stream fails.
			const lateLoad = nodes("Image")[0].props.onLoad as () => void;
			await act(async () => client().handlers.onStatus("error", "The browser stream ended."));
			// It reconnects by itself.
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(fixtures.clients).toHaveLength(2);
			await open();
			await act(async () => {
				client().handlers.onFrame({ sequence: 2n, capturedAtMs: 2n, width: 1280, height: 800, jpeg: jpeg(2) });
				client().handlers.onFrame({ sequence: 3n, capturedAtMs: 3n, width: 1280, height: 800, jpeg: jpeg(3) });
			});
			expect(source()).toBe(encoded(2));
			// The old image's load must not release the new stream's queue.
			await act(async () => { lateLoad(); });
			expect(source()).toBe(encoded(2));
			await act(async () => { nodes("Image")[0].props.onLoad(); });
			expect(source()).toBe(encoded(3));
		} finally {
			vi.useRealTimers();
		}
	});

	it("moves on when a frame fails to decode", async () => {
		await render();
		await open();
		await showFrame();
		await act(async () => { client().handlers.onFrame({ sequence: 2n, capturedAtMs: 2n, width: 1280, height: 800, jpeg: jpeg(2) }); });
		await act(async () => { nodes("Image")[0].props.onError(); });
		expect(source()).toBe(encoded(2));
	});
});

describe("stream stats HUD", () => {
	// The debug-build tests stub __DEV__; it must not outlive them.
	afterEach(() => { vi.unstubAllGlobals(); });

	it("times a new connection's first frame that repeats the image already on screen", async () => {
		vi.stubGlobal("__DEV__", true);
		vi.useFakeTimers();
		vi.resetModules();
		try {
			const { BrowserLivePane: DebugPane } = await import("./BrowserLivePane");
			await act(async () => { screen = create(<DebugPane sessionID="session-1" headerItem={headerItem} />); });
			await open();
			await showFrame();
			await act(async () => { nodes("Image")[0].props.onLoad(); });
			await act(async () => client().handlers.onStatus("error", "The browser stream ended."));
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(fixtures.clients).toHaveLength(2);
			await open();
			// A static page: the new stream's first frame is the same image, so it never loads again.
			await act(async () => { vi.advanceTimersByTime(30); });
			await showFrame();
			await act(async () => { vi.advanceTimersByTime(1_000); });
			const hud = nodes("Text").map((node) => node.props.children).filter((text) => text !== "Reconnecting…");
			expect(hud.join("")).toMatch(/^first \d+ms · /);
		} finally {
			vi.useRealTimers();
		}
	});

	it("is absent from release builds", async () => {
		vi.useFakeTimers();
		try {
			await render();
			await open();
			await showFrame();
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(nodes("Text")).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("measures a release build made for measuring (EXPO_PUBLIC_AO_STREAM_STATS=1)", async () => {
		vi.stubEnv("EXPO_PUBLIC_AO_STREAM_STATS", "1");
		vi.useFakeTimers();
		vi.resetModules();
		try {
			const { BrowserLivePane: MeasuredPane } = await import("./BrowserLivePane");
			await act(async () => { screen = create(<MeasuredPane sessionID="session-1" headerItem={headerItem} />); });
			await open();
			await showFrame();
			await act(async () => { nodes("Image")[0].props.onLoad(); });
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(nodes("Text").map((node) => node.props.children).join("")).toMatch(/^first \d+ms · /);
		} finally {
			vi.useRealTimers();
			vi.unstubAllEnvs();
		}
	});

	it("times decode from the first arrival of an image source still loading", async () => {
		vi.stubGlobal("__DEV__", true);
		vi.useFakeTimers();
		vi.resetModules();
		try {
			const { BrowserLivePane: DebugPane } = await import("./BrowserLivePane");
			await act(async () => { screen = create(<DebugPane sessionID="session-1" headerItem={headerItem} />); });
			await open();
			const same = () => client().handlers.onFrame({ sequence: 1n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: Uint8Array.from([0xff, 0xd8, 0xff, 7]).buffer });
			// The same JPEG twice before the image loads: one request, timed from the first.
			await act(async () => { same(); });
			await act(async () => { vi.advanceTimersByTime(20); same(); });
			await act(async () => { vi.advanceTimersByTime(20); nodes("Image")[0].props.onLoad(); });
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(nodes("Text").map((node) => node.props.children).join("")).toMatch(/ · decode 40ms · /);
		} finally {
			vi.useRealTimers();
		}
	});

	it("times a source shown again after another from its new request, not its old one", async () => {
		vi.stubGlobal("__DEV__", true);
		vi.useFakeTimers();
		vi.resetModules();
		try {
			const { BrowserLivePane: DebugPane } = await import("./BrowserLivePane");
			await act(async () => { screen = create(<DebugPane sessionID="session-1" headerItem={headerItem} />); });
			await open();
			const frame = (marker: number) => client().handlers.onFrame({ sequence: 1n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: Uint8Array.from([0xff, 0xd8, 0xff, marker]).buffer });
			const uri = (marker: number) => `data:image/jpeg;base64,${btoa(String.fromCharCode(0xff, 0xd8, 0xff, marker))}`;
			const load = (marker: number) => nodes("Image").find((node) => node.props.source.uri === uri(marker))!.props.onLoad({ nativeEvent: { source: { uri: uri(marker) } } });
			// A shows and loads (10 ms), then B (30 ms), then A again: A is still
			// decoded in the layer behind, so it comes forward with nothing to
			// decode (0 ms), never timed from A's first arrival (80 ms).
			// Medians: 10 if right, 30 if wrong.
			await act(async () => { frame(1); });
			await act(async () => { vi.advanceTimersByTime(10); load(1); });
			await act(async () => { vi.advanceTimersByTime(10); frame(2); });
			await act(async () => { vi.advanceTimersByTime(30); load(2); });
			await act(async () => { vi.advanceTimersByTime(10); frame(1); });
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(nodes("Text").map((node) => node.props.children).join("")).toMatch(/ · decode 10ms · /);
			// (With the queue, a B and an A arriving while A still decodes never reach
			// the Image: the one request is the first A's, timed from its arrival.)
		} finally {
			vi.useRealTimers();
		}
	});

	it("does not time a new connection's first frame from the last stream's image", async () => {
		vi.stubGlobal("__DEV__", true);
		vi.useFakeTimers();
		vi.resetModules();
		try {
			const { BrowserLivePane: DebugPane } = await import("./BrowserLivePane");
			await act(async () => { screen = create(<DebugPane sessionID="session-1" headerItem={headerItem} />); });
			await open();
			// A frame arrives; its image has not loaded when the stream fails.
			await showFrame();
			await act(async () => client().handlers.onStatus("error", "The browser stream ended."));
			// It reconnects by itself; the new connection starts.
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(fixtures.clients).toHaveLength(2);
			// The kept image finishes loading after the new connection started.
			await act(async () => { nodes("Image")[0].props.onLoad(); });
			await act(async () => { vi.advanceTimersByTime(1_000); });
			const hud = nodes("Text").map((node) => node.props.children).filter((text) => text !== "Reconnecting…");
			expect(hud.join("")).toMatch(/^first – · 0fps/);
		} finally {
			vi.useRealTimers();
		}
	});

	it("shows debug builds the first frame, frame rate and input latency", async () => {
		vi.stubGlobal("__DEV__", true);
		vi.useFakeTimers();
		vi.resetModules();
		try {
			const { BrowserLivePane: DebugPane } = await import("./BrowserLivePane");
			await act(async () => { screen = create(<DebugPane sessionID="session-1" headerItem={headerItem} />); });
			await open();
			await showFrame();
			await act(async () => { gesture("tap").onEnd({ x: 195, y: 300 }, true); });
			await act(async () => { vi.advanceTimersByTime(40); nodes("Image")[0].props.onLoad(); });
			await act(async () => { vi.advanceTimersByTime(1_000); });
			const hud = nodes("Text").map((node) => node.props.children).join("");
			expect(hud).toMatch(/^first \d+ms · 1fps · \d+KB\/s · decode \d+ms · input \d+ms$/);
		} finally {
			vi.useRealTimers();
		}
	});

	it("counts every frame's bytes, including one replaced before it showed", async () => {
		vi.stubGlobal("__DEV__", true);
		vi.useFakeTimers();
		vi.resetModules();
		try {
			const { BrowserLivePane: DebugPane } = await import("./BrowserLivePane");
			await act(async () => { screen = create(<DebugPane sessionID="session-1" headerItem={headerItem} />); });
			await open();
			const jpeg = (fill: number) => { const bytes = new Uint8Array(10_240).fill(fill); bytes.set([0xff, 0xd8, 0xff]); return bytes.buffer; };
			await act(async () => {
				client().handlers.onFrame({ sequence: 1n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: jpeg(1) });
				client().handlers.onFrame({ sequence: 2n, capturedAtMs: 2n, width: 1280, height: 800, jpeg: jpeg(2) });
			});
			// Only the newest frame reaches the screen.
			await act(async () => { vi.advanceTimersByTime(30); nodes("Image")[0].props.onLoad(); });
			await act(async () => { vi.advanceTimersByTime(970); });
			const hud = nodes("Text").map((node) => node.props.children).join("");
			expect(hud).toMatch(/ · 1fps · 20KB\/s · decode 30ms · /);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("live browser recovery", () => {
	const pill = () => nodes("Text").filter((node) => node.props.children === "Reconnecting…");

	it("keeps the Reconnecting… pill after the retry opens, until the new stream draws a frame", async () => {
		vi.useFakeTimers();
		try {
			await render();
			await open();
			await showFrame();
			await act(async () => { client().handlers.onStatus("closed"); });
			expect(pill()).toHaveLength(1);
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(fixtures.clients).toHaveLength(2);
			await open();
			expect(pill()).toHaveLength(1);
			await showFrame();
			expect(pill()).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("with sharing turned off, offers Check again, which starts a new connection", async () => {
		const onDisabled = vi.fn();
		await act(async () => { screen = create(<BrowserLivePane sessionID="session-1" onDisabled={onDisabled} onTitle={onTitle} />); });
		await act(async () => { client().handlers.onDisabled?.(); });
		expect(onDisabled).toHaveBeenCalled();
		const check = nodes("Button").find((node) => node.props.title === "Check again");
		expect(check).toBeDefined();
		await act(async () => { check!.props.onPress(); });
		expect(fixtures.clients).toHaveLength(2);
	});

	it("shows the Reconnecting… pill over the kept frame while the app's own connection returns", async () => {
		await render();
		await open();
		await showFrame();
		fixtures.config = null;
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
		expect(pill()).toHaveLength(1);
	});

	it("a Check again after sharing was off that fails waits for the person instead of retrying", async () => {
		vi.useFakeTimers();
		try {
			await act(async () => { screen = create(<BrowserLivePane sessionID="session-1" onDisabled={vi.fn()} onTitle={onTitle} />); });
			await act(async () => { client().handlers.onDisabled?.(); });
			await act(async () => { nodes("Button").find((node) => node.props.title === "Check again")!.props.onPress(); });
			expect(fixtures.clients).toHaveLength(2);
			await act(async () => { client().handlers.onStatus("error", "gone"); });
			await act(async () => { vi.advanceTimersByTime(60_000); });
			expect(fixtures.clients).toHaveLength(2);
			expect(nodes("Button").find((node) => node.props.title === "Check again")).toBeDefined();
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the host's reason when it stopped the stream for another cause than sharing being off", async () => {
		await render();
		await act(async () => { client().handlers.onDisabled?.("Update the desktop app to view its browser from your phone."); });
		const messages = nodes("EmptyState").map((node) => node.props.message);
		expect(messages).toContain("Update the desktop app to view its browser from your phone.");
	});

	it("mounted while the app is in the background, it opens no stream until the app returns", async () => {
		fixtures.appStateNow = "background";
		await render();
		expect(fixtures.clients).toHaveLength(0);
		await act(async () => { fixtures.appState?.("active"); });
		expect(fixtures.clients).toHaveLength(1);
	});
});

describe("frames on Android", () => {
	const frameAt = (bytes: number[]) => act(async () => {
		client().handlers.onFrame({ sequence: 1n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: Uint8Array.from(bytes).buffer });
	});
	const shown = () => nodes("Image").at(-1)!.props.source.uri as string;

	it("draws frames with no fade-in, which Android plays on every new source", async () => {
		await render();
		await open();
		await frameAt([0xff, 0xd8, 0x01]);
		await frameAt([0xff, 0xd8, 0x02]);
		expect(nodes("Image").length).toBeGreaterThan(0);
		for (const image of nodes("Image")) expect(image.props.fadeDuration).toBe(0);
	});

	it("keeps the shown frame up until the next one has decoded, so nothing blanks between frames", async () => {
		await render();
		await open();
		await frameAt([0xff, 0xd8, 0x01]);
		const first = shown();
		await act(async () => { nodes("Image")[0].props.onLoad?.({ nativeEvent: { source: { width: 1280, height: 800 } } }); });
		await frameAt([0xff, 0xd8, 0x02]);
		// The new frame loads behind the one on screen.
		expect(nodes("Image")).toHaveLength(2);
		expect(shown()).toBe(first);
		const next = nodes("Image").find((image) => image.props.source.uri !== first)!;
		await act(async () => { next.props.onLoad({ nativeEvent: { source: { width: 1280, height: 800 } } }); });
		expect(shown()).not.toBe(first);
	});
});

describe("transport contract", () => {
	function fakeTransport(capabilities: Partial<BrowserCapabilities> = {}) {
		const record = { handlers: null as Handlers | null, sent: [] as unknown[], closed: false };
		const transport: BrowserTransport = {
			capabilities: { text: false, keys: false, viewport: false, quality: false, control: false, dialogs: false, ...capabilities },
			connect(handlers) { record.handlers = handlers as Handlers; handlers.onStatus("connecting"); },
			send(command) { record.sent.push(command); },
			close() { record.closed = true; },
		};
		return { record, transport, factory: () => transport };
	}

	it("a fake transport drives the pane without a paired machine", async () => {
		fixtures.config = null;
		fixtures.paired = false;
		const fake = fakeTransport();
		await act(async () => { screen = create(<BrowserLivePane sessionID="cloud-1" transport={fake.factory} onTitle={onTitle} />); });
		// The local socket is never opened for a supplied transport.
		expect(fixtures.clients).toHaveLength(0);
		await act(async () => {
			fake.record.handlers!.onStatus("open");
			fake.record.handlers!.onState(page);
		});
		expect(onTitle).toHaveBeenLastCalledWith("Todo app");
		await act(async () => { toolbarButton("Reload").props.onPress(); });
		expect(fake.record.sent).toEqual([{ type: "navigate", payload: { action: "reload" } }]);
		act(() => { screen.unmount(); });
		expect(fake.record.closed).toBe(true);
	});

	it("leaves the frame rate alone on a stream that applies only JPEG quality", async () => {
		vi.useFakeTimers();
		try {
			fixtures.networkType = "CELLULAR";
			const fake = fakeTransport({ quality: true });
			await act(async () => { screen = create(<BrowserLivePane sessionID="cloud-1" transport={fake.factory} />); });
			await act(async () => { await Promise.resolve(); });
			await act(async () => {
				fake.record.handlers!.onStatus("open");
				fake.record.handlers!.onState(page);
			});
			// Over cellular's budget for several intervals.
			for (let round = 0; round < 5; round++) {
				await act(async () => {
					vi.advanceTimersByTime(1_500);
					for (let i = 0; i < 4; i++) fake.record.handlers!.onFrame({ sequence: BigInt(round * 4 + i + 1), capturedAtMs: 1n, width: 1280, height: 800, jpeg: new Uint8Array(102_400).fill(i).buffer });
					vi.advanceTimersByTime(500);
				});
			}
			const sent = fake.record.sent.filter((command) => (command as { type: string }).type === "quality").map((command) => (command as { payload: unknown }).payload);
			// Quality goes below the desktop's floor instead.
			expect(sent.at(-1)).toEqual({ quality: 20, maxFps: 15 });
			expect(sent.every((payload) => (payload as { maxFps: number }).maxFps === 15)).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("names the agent's browser in its copy for a Cloud stream", async () => {
		const fake = fakeTransport();
		await act(async () => { screen = create(<BrowserLivePane sessionID="cloud-1" transport={fake.factory} browserName="agent browser" />); });
		await act(async () => {
			fake.record.handlers!.onStatus("open");
			fake.record.handlers!.onState(page);
		});
		expect(nodes("EmptyState").map((node) => node.props.title)).toContain("Waiting for the agent browser…");
		expect(nodes("View").some((node) => node.props.accessibilityLabel === "Agent browser, Todo app")).toBe(true);
		expect(nodes("OpenURLPrompt")[0].props.browserName).toBe("agent browser");
	});

	it("draws only a fullscreen frame's page part, so taps land where it shows", async () => {
		const fake = fakeTransport();
		await act(async () => { screen = create(<BrowserLivePane sessionID="cloud-1" transport={fake.factory} />); });
		await act(async () => {
			fake.record.handlers!.onStatus("open");
			fake.record.handlers!.onState(page);
			nodes("View").find((node) => typeof node.props.onLayout === "function")!.props.onLayout({ nativeEvent: { layout: { width: 400, height: 225 } } });
			fake.record.handlers!.onFrame({ sequence: 1n, capturedAtMs: 1n, width: 1280, height: 720, jpeg: new ArrayBuffer(3), crop: { width: 1280, height: 720, imageWidth: 1920, imageHeight: 1080 } } as never);
		});
		const [image] = nodes("Image");
		// The 400×225 frame shows the 1280×720 crop; the 1920×1080 image overflows it, clipped.
		expect(image.props.style).toEqual({ position: "absolute", left: 0, top: 0, width: 600, height: 337.5 });
		await act(async () => { gesture("tap").onEnd({ x: 400, y: 225 }, true); });
		expect(fake.record.sent.at(-1)).toMatchObject({ payload: { kind: "pointer", x: 1, y: 1 } });
	});

	it("reconnects by itself when an open stream closes, saying so instead of failing", async () => {
		vi.useFakeTimers();
		try {
			const fake = fakeTransport();
			let made = 0;
			const factory = () => { made++; return fake.transport; };
			await act(async () => { screen = create(<BrowserLivePane sessionID="cloud-1" transport={factory} />); });
			await act(async () => {
				fake.record.handlers!.onStatus("open");
				fake.record.handlers!.onState(page);
			});
			await act(async () => { fake.record.handlers!.onStatus("closed"); });
			expect(nodes("EmptyState").map((node) => node.props.title)).toContain("Reconnecting…");
			expect(nodes("EmptyState").map((node) => node.props.title)).not.toContain("Couldn't connect to the browser");
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(made).toBe(2);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the last frame under a Reconnecting… pill, untouchable, until the stream is back", async () => {
		vi.useFakeTimers();
		try {
			await render();
			await open();
			await showFrame();
			await act(async () => { client().handlers.onStatus("error", "The browser stream ended."); });
			expect(nodes("Image")).toHaveLength(1);
			expect(nodes("Text").map((node) => node.props.children)).toContain("Reconnecting…");
			expect(gesture("tap").enabled).toBe(false);
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(fixtures.clients).toHaveLength(2);
			// The new stream is open and alive, but its first frame hasn't come:
			// the image on screen is the old page, so a tap could hit anything.
			await open();
			await act(async () => { (client().handlers as { onAlive?(info: { heartbeat: boolean }): void }).onAlive?.({ heartbeat: true }); });
			expect(gesture("tap").enabled).toBe(false);
			expect(gesture("pan").enabled).toBe(false);
			await showFrame();
			expect(nodes("Text").map((node) => node.props.children)).not.toContain("Reconnecting…");
			expect(gesture("tap").enabled).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a failover address saying sharing is off doesn't end the stream: it reconnects and resumes on the primary", async () => {
		vi.useFakeTimers();
		try {
			const onDisabled = vi.fn();
			const primary = { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test" };
			const failover = { host: "10.0.0.9", httpPort: "61498", muxPort: "61498", password: "test" };
			const view = () => <BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} onDisabled={onDisabled} />;
			fixtures.config = primary;
			await act(async () => { screen = create(view()); });
			await open();
			await showFrame();
			// The primary drops; the app moves to the host's other address.
			fixtures.config = failover;
			await act(async () => { screen.update(view()); });
			const onFailover = client();
			await act(async () => { onFailover.handlers.onStatus("error"); onFailover.handlers.onDisabled?.(); });
			expect(onDisabled).not.toHaveBeenCalled();
			expect(nodes("Image")).toHaveLength(1);
			expect(nodes("Text").map((node) => node.props.children)).toContain("Reconnecting…");
			// It keeps trying with backoff rather than stopping.
			const before = fixtures.clients.length;
			await act(async () => { vi.advanceTimersByTime(1_000); });
			expect(fixtures.clients.length).toBe(before + 1);
			// The primary is back: the stream resumes there.
			fixtures.config = primary;
			await act(async () => { screen.update(view()); });
			await open();
			await showFrame();
			expect(nodes("Text").map((node) => node.props.children)).not.toContain("Reconnecting…");
			expect(gesture("tap").enabled).toBe(true);
			expect(onDisabled).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});

	it("once the stream opens on the new address, that address saying sharing is off is final", async () => {
		const onDisabled = vi.fn();
		const primary = { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test" };
		const other = { host: "10.0.0.9", httpPort: "61498", muxPort: "61498", password: "test" };
		const view = () => <BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} onDisabled={onDisabled} />;
		fixtures.config = primary;
		await act(async () => { screen = create(view()); });
		await open();
		fixtures.config = other;
		await act(async () => { screen.update(view()); });
		// B opens: it is now where the stream lives.
		await open();
		await showFrame();
		// The person turns sharing off on the desktop while B is selected.
		await act(async () => { client().handlers.onStatus("error"); client().handlers.onDisabled?.(); });
		expect(onDisabled).toHaveBeenCalledTimes(1);
	});

	it("the primary itself saying sharing is off still stops for good", async () => {
		const onDisabled = vi.fn();
		await act(async () => { screen = create(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} onDisabled={onDisabled} />); });
		await open();
		await showFrame();
		await act(async () => { client().handlers.onStatus("error"); client().handlers.onDisabled?.(); });
		expect(onDisabled).toHaveBeenCalledTimes(1);
	});

	it("closes the stream in the background and reconnects on return", async () => {
		await render();
		await open();
		await act(async () => { fixtures.appState?.("background"); });
		expect(client().closed).toBe(true);
		expect(fixtures.clients).toHaveLength(1);
		await act(async () => { fixtures.appState?.("active"); });
		expect(fixtures.clients).toHaveLength(2);
		expect(client().closed).toBe(false);
	});

	it("reconnects at once when the phone comes back online", async () => {
		await render();
		await act(async () => { fixtures.network?.({ isConnected: false }); });
		await act(async () => { client().handlers.onStatus("error", "offline"); });
		await act(async () => { fixtures.network?.({ isConnected: true }); });
		expect(fixtures.clients).toHaveLength(2);
	});

	it("the pane keeps the local transport's capabilities: pointer input always reaches it", async () => {
		await render();
		await open();
		await showFrame();
		const tap = gesture("tap");
		await act(async () => { tap.onEnd({ x: 195, y: 300 }, true); });
		expect(sent().map((command) => (command as { payload: { kind: string } }).payload.kind)).toEqual(["pointer", "pointer"]);
	});
});
