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
	appState: null as ((state: string) => void) | null,
	appStateNow: "active",
	cancelAnimation: vi.fn(),
	keyboard: {} as Record<string, (e: { endCoordinates: { height: number } }) => void>,
	network: null as ((state: { isConnected: boolean }) => void) | null,
}));

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		Image: host("Image"), View: host("View"), Text: host("Text"),
		AppState: { get currentState() { return fixtures.appStateNow; }, addEventListener: (_event: string, listener: (state: string) => void) => { fixtures.appState = listener; return { remove: () => { fixtures.appState = null; } }; } },
		Platform: fixtures.platform,
		Keyboard: { addListener: (event: string, listener: (e: { endCoordinates: { height: number } }) => void) => { fixtures.keyboard[event] = listener; return { remove: () => { delete fixtures.keyboard[event]; } }; } },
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
		Gesture: { Tap: () => builder("tap"), Pan: () => builder("pan"), Pinch: () => builder("pinch"), Race: (...gestures: unknown[]) => ({ race: gestures }), Exclusive: (...gestures: unknown[]) => ({ exclusive: gestures }) },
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
		cancelAnimation: fixtures.cancelAnimation,
	};
});
vi.mock("expo-network", () => ({
	addNetworkStateListener: (listener: (state: { isConnected: boolean }) => void) => { fixtures.network = listener; return { remove: () => { fixtures.network = null; } }; },
}));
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
		readonly capabilities = { text: true, keys: true, viewport: false, quality: false, control: false, dialogs: false };
		record: { handlers: Handlers; sent: unknown[]; closed: boolean } | null = null;
		connect(handlers: Handlers) {
			this.record = { handlers, sent: [], closed: false };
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

import { BrowserLivePane, isBlankPageURL } from "./BrowserLivePane";
import { idleWait, LOADED_GRACE_MS, OPENING_CEILING_MS, OPENING_TIMEOUT_MS, openingStep, type OpeningEvent, type OpeningWait } from "./openingWait";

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
const onAddress = vi.fn();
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
function gesture(kind: "tap" | "doubleTap" | "pan" | "pinch"): Record<string, (...args: unknown[]) => void> & GestureConfig {
	const race = nodes("GestureDetector")[0].props.gesture.race as Array<GestureConfig & { exclusive?: GestureConfig[] }>;
	const all = race.flatMap((entry) => ("exclusive" in entry ? entry.exclusive as GestureConfig[] : [entry]));
	// The builders answer any property with a setter, so ask what was set.
	const taps = (entry: GestureConfig) => ("numberOfTaps" in entry ? entry.numberOfTaps : 1);
	if (kind === "doubleTap") return all.find((entry) => entry.kind === "tap" && taps(entry) === 2) as never;
	if (kind === "tap") return all.find((entry) => entry.kind === "tap" && taps(entry) === 1) as never;
	return all.find((entry) => entry.kind === kind) as never;
}

async function render() {
	await act(async () => { screen = create(<BrowserLivePane sessionID="session-1" onTitle={onTitle} onAddress={onAddress} headerItem={headerItem} />); });
}

async function open(state: BrowserLiveState = page) {
	await act(async () => {
		client().handlers.onStatus("open");
		client().handlers.onState(state);
	});
}

/** A 1280×800 frame in a 390×600 viewport: fitted 390×243.75 at the top of 178.125. */
/** Pages open at the reading zoom; a double-tap goes to fit, the whole page. */
async function toFit() {
	await act(async () => gesture("doubleTap").onEnd({ x: 195, y: 300 }, true));
}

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
	fixtures.appStateNow = "active";
	onTitle.mockClear();
	onAddress.mockClear();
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

	it("says when a page loads in a tab the phone isn't showing", async () => {
		await render();
		await open();
		const toast = () => nodes("ToastHost")[0].props.toast.current;
		const tab2 = (url: string) => [page.tabs[0]!, { ...page.tabs[1]!, url }];
		// The phone's own tab moving, or the phone switching tabs, says nothing.
		await open({ ...page, url: "http://localhost:3000/next", tabs: [{ ...page.tabs[0]!, url: "http://localhost:3000/next" }, page.tabs[1]!] });
		await open({ ...page, activeTabId: "t2", tabs: [{ ...page.tabs[0]!, active: false }, { ...page.tabs[1]!, active: true }] });
		await open();
		expect(toast()).toBeFalsy();
		// Another tab's page changing does, once each time it moves.
		await open({ ...page, tabs: tab2("https://example.com/") });
		expect(toast()).toMatchObject({ text: "A page is loading in another tab. Switch to it from the tab menu.", duration: "long" });
		const first = toast();
		await open({ ...page, title: "Still here", tabs: tab2("https://example.com/") });
		expect(toast()).toBe(first);
		// A new blank tab is not a page loading.
		await open({ ...page, tabs: [...tab2("https://example.com/"), { id: "t3", title: "", url: "about:blank", active: false }] });
		expect(toast()).toBe(first);
		// A new tab opening straight onto a page is.
		await open({ ...page, tabs: [...tab2("https://example.com/"), { id: "t3", title: "", url: "about:blank", active: false }, { id: "t4", title: "", url: "https://wikipedia.org/", active: false }] });
		expect(toast()).not.toBe(first);
		const second = toast();
		await open({ ...page, tabs: [...tab2("https://example.com/"), { id: "t3", title: "", url: "about:blank", active: false }, { id: "t4", title: "", url: "https://wikipedia.org/", active: false }] });
		expect(toast()).toBe(second);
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

	it("tells the bar the page's address while one shows", async () => {
		await render();
		expect(onAddress).toHaveBeenLastCalledWith(undefined);
		await open();
		expect(onAddress).toHaveBeenLastCalledWith(page.url);
		await open({ ...page, url: "", title: "" });
		expect(onAddress).toHaveBeenLastCalledWith(undefined);
		await open();
		act(() => screen.unmount());
		expect(onAddress).toHaveBeenLastCalledWith(undefined);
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

	it("says when the agent takes the browser, once each time", async () => {
		await render();
		await open();
		const toast = () => nodes("ToastHost")[0].props.toast.current;
		const said = "The agent is using the desktop browser. Touch the page to take over.";
		expect(toast()).toBeFalsy();
		await open({ ...page, control: "agent" } as BrowserLiveState);
		const first = toast();
		expect(first.text).toBe(said);
		// The agent keeping it says nothing new; the person taking it back and
		// the agent taking it again does.
		await open({ ...page, title: "Next", control: "agent" } as BrowserLiveState);
		expect(toast()).toBe(first);
		await open({ ...page, control: "human" } as BrowserLiveState);
		await open({ ...page, control: "agent" } as BrowserLiveState);
		expect(toast()).not.toBe(first);
		expect(toast().text).toBe(said);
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

describe("an about:blank page", () => {
	it("is shown as nothing open, with Open URL, not as a white page", async () => {
		await render();
		await open({ ...page, url: "about:blank", title: "", tabs: [{ id: "t1", title: "", url: "about:blank", active: true }] });
		await showFrame();
		expect(nodes("EmptyState")[0]?.props.title).toBe("Nothing is open in the desktop browser yet");
		expect(nodes("Image")).toHaveLength(0);
	});

	it("drops the last page's title while about:blank shows, even if the tab list still names it", async () => {
		await render();
		await open();
		expect(onTitle).toHaveBeenLastCalledWith("Todo app");
		await open({ ...page, url: "about:blank" });
		expect(onTitle).toHaveBeenLastCalledWith(undefined);
	});

	// Until the first navigation commits, a new tab still reports about:blank.
	it("waits, rather than offering Open URL again, while a new tab's first page loads", async () => {
		await render();
		await open({ ...page, url: "about:blank", title: "", loading: true });
		await showFrame();
		expect(nodes("EmptyState")[0]?.props).toMatchObject({ busy: true, title: "Waiting for the desktop browser…" });
		expect(nodes("Button").filter((node) => node.props.title === "Open URL…")).toHaveLength(0);
		expect(nodes("Image")).toHaveLength(0);
	});

	// On a Pixel 7 the host said nothing for a moment after Open URL, then sent
	// the new URL over the blank page's white frame: "Nothing is open" stayed up
	// to be tapped again, then a white page showed before the real one.
	it("waits from Open URL until the new page's own frame, not the blank page's", async () => {
		const blankPage = { ...page, url: "about:blank", title: "" };
		await render();
		await open(blankPage);
		await showFrame();
		await act(async () => nodes("OpenURLPrompt")[0].props.onSubmit("wikipedia.org"));
		const waiting = () => nodes("EmptyState").some((node) => node.props.busy && node.props.title === "Waiting for the desktop browser…");
		expect(waiting()).toBe(true);
		expect(nodes("Button").filter((node) => node.props.title === "Open URL…")).toHaveLength(0);

		await open({ ...page, url: "https://www.wikipedia.org/", title: "wikipedia.org", loading: true });
		expect(waiting()).toBe(true);
		expect(nodes("Image")).toHaveLength(0);

		await act(async () => client().handlers.onFrame({ sequence: 2n, capturedAtMs: 2n, width: 1280, height: 800, jpeg: Uint8Array.from([0xff, 0xd8, 0xfe]).buffer }));
		expect(waiting()).toBe(false);
		expect(nodes("Image")).toHaveLength(1);
	});

	it("shows the new page's first frame even when it is the same white as the blank one", async () => {
		await render();
		await open({ ...page, url: "about:blank", title: "" });
		await showFrame();
		await act(async () => nodes("OpenURLPrompt")[0].props.onSubmit("example.com/blank-white"));
		await open({ ...page, url: "https://example.com/blank-white", title: "", loading: true });
		expect(nodes("Image")).toHaveLength(0);
		await showFrame();
		expect(nodes("Image")).toHaveLength(1);
		expect(nodes("EmptyState").some((node) => node.props.busy)).toBe(false);
	});

	it("counts a same-white frame that lands in one render with the new URL", async () => {
		await render();
		await open({ ...page, url: "about:blank", title: "" });
		await showFrame();
		await act(async () => nodes("OpenURLPrompt")[0].props.onSubmit("example.com/blank-white"));
		await act(async () => {
			client().handlers.onState({ ...page, url: "https://example.com/blank-white", title: "", loading: true });
			client().handlers.onFrame({ sequence: 2n, capturedAtMs: 2n, width: 1280, height: 800, jpeg: Uint8Array.from([0xff, 0xd8, 0xff]).buffer });
		});
		expect(nodes("Image")).toHaveLength(1);
		expect(nodes("EmptyState").some((node) => node.props.busy)).toBe(false);
	});

	// The desktop drops a frame identical to the last, so such a page sends none.
	it("shows a page that draws the blank page's white once it has loaded and no frame comes through the grace", async () => {
		vi.useFakeTimers();
		try {
			await render();
			await open({ ...page, url: "about:blank", title: "" });
			await showFrame();
			await act(async () => nodes("OpenURLPrompt")[0].props.onSubmit("example.com/blank-white"));
			await open({ ...page, url: "https://example.com/blank-white", title: "", loading: true });
			await open({ ...page, url: "https://example.com/blank-white", title: "", loading: false });
			// Loaded before any frame of it (as on a Pixel 7): still waiting.
			expect(nodes("Image")).toHaveLength(0);
			await act(async () => { vi.advanceTimersByTime(1_500); });
			expect(nodes("Image")).toHaveLength(1);
			expect(nodes("EmptyState").some((node) => node.props.busy)).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("times the wait from Open URL, and past it keeps a still-loading new page's blank frame hidden", async () => {
		vi.useFakeTimers();
		try {
			await render();
			await open({ ...page, url: "about:blank", title: "" });
			await showFrame();
			await act(async () => nodes("OpenURLPrompt")[0].props.onSubmit("wikipedia.org"));
			await act(async () => { vi.advanceTimersByTime(10_000); });
			await open({ ...page, url: "https://www.wikipedia.org/", title: "Wikipedia", loading: true });
			await act(async () => { vi.advanceTimersByTime(8_000); });
			// The host navigated and the page is still loading: the white frame isn't shown as it.
			expect(nodes("EmptyState").some((node) => node.props.busy)).toBe(true);
			expect(nodes("Image")).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a host refusal of the Open URL ends the wait, with Open URL back", async () => {
		await render();
		await open({ ...page, url: "about:blank", title: "" });
		await showFrame();
		await act(async () => nodes("OpenURLPrompt")[0].props.onSubmit("not a url"));
		expect(nodes("EmptyState")[0]?.props.busy).toBe(true);
		await act(async () => client().handlers.onStatus("open", "Enter a web address."));
		expect(nodes("EmptyState")[0]?.props.title).toBe("Nothing is open in the desktop browser yet");
	});

	it("a reconnect during the wait doesn't cancel it", async () => {
		await render();
		await open({ ...page, url: "about:blank", title: "" });
		await showFrame();
		await act(async () => nodes("OpenURLPrompt")[0].props.onSubmit("wikipedia.org"));
		await act(async () => { client().handlers.onStatus("connecting"); client().handlers.onStatus("open"); });
		await open({ ...page, url: "https://www.wikipedia.org/", title: "Wikipedia", loading: true });
		expect(nodes("Image")).toHaveLength(0);
		expect(nodes("EmptyState").some((node) => node.props.busy)).toBe(true);
	});

	// iOS calls the prompt's submit only after its dismiss animation.
	it("shows no empty state behind an open Open URL prompt", async () => {
		await render();
		await open({ ...page, url: "about:blank", title: "" });
		await showFrame();
		await act(async () => nodes("EmptyState")[0].findByType("Button" as never).props.onPress());
		expect(nodes("EmptyState").filter((node) => String(node.props.title).startsWith("Nothing is open"))).toHaveLength(0);
	});

	it("stops waiting when another tab is picked before the page opens", async () => {
		const tabA = { id: "a", title: "", url: "about:blank", active: true };
		const tabB = { id: "b", title: "", url: "about:blank", active: false };
		await render();
		await open({ ...page, url: "about:blank", title: "", activeTabId: "a", tabs: [tabA, tabB] });
		await showFrame();
		await act(async () => nodes("OpenURLPrompt")[0].props.onSubmit("wikipedia.org"));
		expect(nodes("EmptyState")[0]?.props.busy).toBe(true);
		await open({ ...page, url: "about:blank", title: "", activeTabId: "b", tabs: [{ ...tabA, active: false }, { ...tabB, active: true }] });
		expect(nodes("EmptyState")[0]?.props.title).toBe("Nothing is open in the desktop browser yet");
	});

	it("offers Open URL again when the host never navigates", async () => {
		vi.useFakeTimers();
		try {
			await render();
			await open({ ...page, url: "about:blank", title: "" });
			await showFrame();
			await act(async () => nodes("OpenURLPrompt")[0].props.onSubmit("wikipedia.org"));
			expect(nodes("EmptyState")[0]?.props.busy).toBe(true);
			await act(async () => { vi.advanceTimersByTime(15_000); });
			expect(nodes("EmptyState")[0]?.props.title).toBe("Nothing is open in the desktop browser yet");
		} finally {
			vi.useRealTimers();
		}
	});

	it("counts as blank: none, about:blank with any query or fragment, and about:srcdoc", () => {
		for (const url of ["", "about:blank", "about:blank#top", "about:blank?x=1", "about:srcdoc"]) expect(isBlankPageURL(url)).toBe(true);
		for (const url of ["about:blankx", "about:blank.html", "https://example.com/about:blank", "about:config"]) expect(isBlankPageURL(url)).toBe(false);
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
	it("leaves the page an accessible image on iOS, where that takes no input focus", async () => {
		fixtures.platform.OS = "ios";
		await render();
		await open();
		await showFrame();
		const frame = nodes("GestureDetector")[0].findByType("View" as never);
		expect(frame.props).toMatchObject({ accessible: true, accessibilityRole: "image", accessibilityLabel: "Desktop browser, Todo app" });
	});

	it("stays still until there is a frame to touch, and ignores a screen reader's activation", async () => {
		await render();
		await open();
		expect(gesture("tap").enabled).toBe(false);
		await showFrame();
		expect(gesture("tap").enabled).toBe(true);
		const frame = nodes("GestureDetector")[0].findByType("View" as never);
		// Android: TalkBack reaches it by its label, but it is never focusable.
		// \`accessible\` makes an Android view focusable (it wins over
		// \`focusable={false}\`), and once it took focus Android drew its grey
		// highlight over the page and served the keyboard to it (267's run:
		// mServedView was this ReactViewGroup, inputType 0).
		expect(frame.props).toMatchObject({ accessible: false, focusable: false, importantForAccessibility: "yes", accessibilityRole: "image", accessibilityLabel: "Desktop browser, Todo app" });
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

	it("clicks the page where a tap lands, and ignores the letterbox", async () => {
		await render();
		await open();
		await showFrame();
		await toFit();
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
		await toFit();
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
		// At 2x this page is still shorter than the pane, so it stays centred: an
		// up-drag scrolls the page instead of moving the image into the letterbox.
		await act(async () => gesture("pan").onChange({ changeX: 0, changeY: -30 }));
		expect(sent()[0]).toEqual({ type: "input", payload: { kind: "wheel", deltaX: 0, deltaY: -30 / (fitted * 2) } });
		client().sent.length = 0;
		await act(async () => gesture("tap").onEnd({ x: 195 + 97.5, y: 300 }, true));
		expect(sent()[0]).toEqual({ type: "input", payload: { kind: "pointer", phase: "down", x: 0.625, y: 0.5, button: "left" } });
	});
});

describe("reading a desktop page on the phone", () => {
	it("double-tap zooms in at the tap and back out; a tap there still clicks what was under it", async () => {
		await render();
		await open();
		await showFrame();
		await toFit();
		await act(async () => gesture("tap").onEnd({ x: 100, y: 250 }, true));
		const atFit = sent()[0];
		client().sent.length = 0;
		await act(async () => gesture("doubleTap").onEnd({ x: 100, y: 250 }, true));
		await act(async () => gesture("tap").onEnd({ x: 100, y: 250 }, true));
		// Sideways the tapped spot stays under the finger; up and down the image
		// now fills the pane, so it is held to the image's edges.
		expect((sent()[0] as { payload: { x: number } }).payload.x).toBeCloseTo((atFit as { payload: { x: number } }).payload.x);
		// Zoomed in: a sideways drag pans instead of scrolling.
		client().sent.length = 0;
		await act(async () => gesture("pan").onChange({ changeX: -10, changeY: 0 }));
		expect(sent()).toEqual([]);
		// Double-tap again: back to fit, where a drag scrolls the page.
		await act(async () => gesture("doubleTap").onEnd({ x: 100, y: 250 }, true));
		await act(async () => gesture("pan").onChange({ changeX: 0, changeY: -10 }));
		expect(sent()[0]).toMatchObject({ payload: { kind: "wheel" } });
	});

	it("a reconnect keeps the zoom the person chose: the same page doesn't reopen at the reading zoom", async () => {
		await render();
		await open();
		await showFrame();
		await toFit();
		fixtures.config = null;
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
		fixtures.config = { host: "desktop.local", httpPort: "3011", muxPort: "3011", password: "test" };
		await act(async () => { screen.update(<BrowserLivePane sessionID="session-1" onTitle={onTitle} headerItem={headerItem} />); });
		await open();
		await showFrame();
		// Still at fit: a sideways drag scrolls the page (at the reading zoom it would pan).
		client().sent.length = 0;
		await act(async () => gesture("pan").onChange({ changeX: -10, changeY: 0 }));
		expect(sent()[0]).toMatchObject({ payload: { kind: "wheel" } });
	});

	it("a frame that lands while the pane has no height still opens at the reading zoom once it has one", async () => {
		await render();
		await open();
		const layout = (height: number) => nodes("View").find((node) => typeof node.props.onLayout === "function")!.props.onLayout({ nativeEvent: { layout: { width: 390, height } } });
		await act(async () => {
			layout(0);
			client().handlers.onFrame({ sequence: 1n, capturedAtMs: 1n, width: 1280, height: 800, jpeg: Uint8Array.from([0xff, 0xd8, 0xff]).buffer });
		});
		await act(async () => layout(600));
		// At the reading zoom a sideways drag pans the view; at fit it would scroll the page.
		client().sent.length = 0;
		await act(async () => gesture("pan").onChange({ changeX: -10, changeY: 0 }));
		expect(sent()).toEqual([]);
	});

	it("pan, then tap a field: the focus and title updates that follow leave the view where it is", async () => {
		await render();
		await open();
		await showFrame();
		// Pan sideways at the reading zoom, then note where a tap lands on the page.
		await act(async () => gesture("pan").onChange({ changeX: -60, changeY: 0 }));
		client().sent.length = 0;
		await act(async () => gesture("tap").onEnd({ x: 120, y: 300 }, true));
		const before = sent()[0];
		// The tap focused a field: the host reports focus, a new title and a new
		// frame on the same URL, and a stale blip comes and goes.
		await open({ ...page, title: "Sign in", focusedEditable: { kind: "email" } } as never);
		await showFrame();
		await act(async () => { client().handlers.onStatus("open"); });
		client().sent.length = 0;
		await act(async () => gesture("tap").onEnd({ x: 120, y: 300 }, true));
		expect(sent()[0]).toEqual(before);
	});

	it("a pan or a pinch that starts mid-animation stops every part of it, so scale and position never drift apart", async () => {
		await render();
		await open();
		await showFrame();
		fixtures.cancelAnimation.mockClear();
		await act(async () => gesture("pan").onStart?.({}));
		expect(fixtures.cancelAnimation).toHaveBeenCalledTimes(3);
		fixtures.cancelAnimation.mockClear();
		await act(async () => gesture("pinch").onStart({ focalX: 195, focalY: 300 }));
		expect(fixtures.cancelAnimation).toHaveBeenCalledTimes(3);
	});

	it("a drag past the zoomed view's edge scrolls the page with what is left", async () => {
		await render();
		await open();
		await showFrame();
		await act(async () => gesture("doubleTap").onEnd({ x: 195, y: 300 }, true));
		await act(async () => gesture("pan").onChange({ changeX: 0, changeY: -5000 }));
		expect(sent()[0]).toMatchObject({ payload: { kind: "wheel" } });
	});

	it("a page opens readable, zoomed to its top, centred across, and so does the next page after navigating", async () => {
		await render();
		await open();
		await showFrame();
		// No gesture yet: a tap near the pane's top-centre lands near the page's top-centre.
		await act(async () => gesture("tap").onEnd({ x: 195, y: 10 }, true));
		const first = sent()[0] as { payload: { x: number; y: number } };
		expect(first.payload.x).toBeCloseTo(0.5, 2);
		expect(first.payload.y).toBeLessThan(0.05);
		// Zoomed in, a sideways drag pans across the page instead of scrolling it.
		client().sent.length = 0;
		await act(async () => gesture("pan").onChange({ changeX: -10, changeY: 0 }));
		expect(sent()).toEqual([]);
		// The image fills the pane's height, so an up-drag scrolls the page at once: no letterbox to pan into.
		await act(async () => gesture("pan").onChange({ changeX: 0, changeY: -10 }));
		expect(sent()[0]).toMatchObject({ payload: { kind: "wheel" } });
		// Go to fit, then navigate: the next page opens readable again.
		await toFit();
		await open({ ...page, url: "http://localhost:3000/other" });
		await showFrame();
		client().sent.length = 0;
		await act(async () => gesture("tap").onEnd({ x: 195, y: 10 }, true));
		expect((sent()[0] as { payload: { x: number } }).payload.x).toBeCloseTo(0.5, 2);
	});

	it("the keyboard for this app's own Open URL prompt scrolls nothing, even with a page field focused", async () => {
		await render();
		await open({ ...page, focusedEditable: { kind: "email" } } as never);
		await showFrame();
		await act(async () => gesture("tap").onEnd({ x: 195, y: 560 }, true));
		await act(async () => menuAction(tabsMenu(), "Open URL…").props.onPress());
		client().sent.length = 0;
		await act(async () => fixtures.keyboard.keyboardDidShow?.({ endCoordinates: { height: 300 } }));
		expect(sent()).toEqual([]);
	});

	it("a keyboard with no page field focused, or while the stream is stale, scrolls nothing", async () => {
		await render();
		await open();
		await showFrame();
		await act(async () => gesture("tap").onEnd({ x: 195, y: 560 }, true));
		client().sent.length = 0;
		// The host reports no focused field: the keyboard is something else's.
		await act(async () => fixtures.keyboard.keyboardDidShow?.({ endCoordinates: { height: 300 } }));
		expect(sent()).toEqual([]);
		// A focused field, but the stream dropped: no input to the page.
		await open({ ...page, focusedEditable: { kind: "text" } } as never);
		await act(async () => gesture("tap").onEnd({ x: 195, y: 560 }, true));
		await act(async () => { client().handlers.onStatus("closed"); });
		client().sent.length = 0;
		await act(async () => fixtures.keyboard.keyboardDidShow?.({ endCoordinates: { height: 300 } }));
		expect(sent()).toEqual([]);
	});

	it("when the keyboard opens for a tapped field the host reports focused, the page moves it above the keyboard, once", async () => {
		await render();
		await open({ ...page, focusedEditable: { kind: "email" } } as never);
		await showFrame();
		await toFit();
		await act(async () => gesture("doubleTap").onEnd({ x: 195, y: 300 }, true));
		await act(async () => gesture("tap").onEnd({ x: 195, y: 400 }, true));
		const before = sent().at(-1);
		client().sent.length = 0;
		await act(async () => fixtures.keyboard.keyboardDidShow?.({ endCoordinates: { height: 300 } }));
		// The image already fills the pane's height, so the page scrolls the field up instead.
		const wheel = sent().find((command) => (command as { payload: { kind: string } }).payload.kind === "wheel") as { payload: { deltaY: number } } | undefined;
		// The same direction as a finger dragging the page up.
		expect(wheel?.payload.deltaY).toBeLessThan(0);
		void before;
		// The tap is used up: a later keyboard with no new tap does nothing.
		client().sent.length = 0;
		await act(async () => fixtures.keyboard.keyboardDidShow?.({ endCoordinates: { height: 300 } }));
		expect(sent()).toEqual([]);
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

	it("names the agent's browser in its copy for a Cloud stream", async () => {
		const fake = fakeTransport();
		await act(async () => { screen = create(<BrowserLivePane sessionID="cloud-1" transport={fake.factory} browserName="agent browser" />); });
		await act(async () => {
			fake.record.handlers!.onStatus("open");
			fake.record.handlers!.onState(page);
		});
		expect(nodes("EmptyState").map((node) => node.props.title)).toContain("Waiting for the agent browser…");
		expect(nodes("View").some((node) => node.props.accessibilityLabel === "Agent browser, Todo app")).toBe(true);
	});

	it("opens Open URL from outside on the page's own address, only while it can take one", async () => {
		const fake = fakeTransport();
		const openURLRef: { current: (() => void) | null } = { current: null };
		// The header offers it only while it works: told each time that changes.
		const canOpen = vi.fn();
		await act(async () => { screen = create(<BrowserLivePane sessionID="cloud-1" transport={fake.factory} browserName="agent browser" openURLRef={openURLRef} onCanOpenURL={canOpen} />); });
		expect(openURLRef.current).toBeNull();
		expect(canOpen.mock.lastCall).toEqual([false]);
		await act(async () => {
			fake.record.handlers!.onStatus("open");
			fake.record.handlers!.onState(page);
		});
		expect(openURLRef.current).toBeTypeOf("function");
		expect(canOpen.mock.lastCall).toEqual([true]);
		// A new page while open is no change: nothing more to tell.
		const told = canOpen.mock.calls.length;
		await act(async () => fake.record.handlers!.onState({ ...page, title: "Next" }));
		expect(canOpen.mock.calls).toHaveLength(told);
		await act(async () => openURLRef.current!());
		expect(nodes("OpenURLPrompt")[0].props).toMatchObject({ visible: true, defaultValue: "http://localhost:3000/" });
		// A blank page has no address to start from.
		await act(async () => fake.record.handlers!.onState({ ...page, url: "", title: "" }));
		expect(nodes("OpenURLPrompt")[0].props.defaultValue).toBeUndefined();
		await act(async () => fake.record.handlers!.onStatus("error", "gone"));
		expect(openURLRef.current).toBeNull();
		expect(canOpen.mock.lastCall).toEqual([false]);
		await act(async () => fake.record.handlers!.onStatus("open"));
		expect(canOpen.mock.lastCall).toEqual([true]);
		act(() => { screen.unmount(); });
		expect(openURLRef.current).toBeNull();
		expect(canOpen.mock.lastCall).toEqual([false]);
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


// A seeded property test: after Open URL on a blank tab, the host's messages
// (the url, the loading flag, frames, tab lists, the stream reconnecting) come
// in any order. An oracle tracks the facts on its own; the machine may stop
// waiting only for one of the reasons below.

function seededRandom(seed: number) {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

type World = { blank: boolean; loading: boolean; tab: string | undefined; frames: number; now: number };

function checkOpeningWait(seed: number) {
	const next = seededRandom(seed);
	const world: World = { blank: true, loading: false, tab: next() < 0.3 ? undefined : "t1", frames: 3, now: 0 };
	let wait: OpeningWait = openingStep(idleWait, { kind: "open", tab: world.tab, frames: world.frames, now: 0 });
	// The oracle's facts since the Open URL.
	let leftBlankAt: number | null = null;
	let sawLoading = false;
	let loadedAt: number | null = null;
	let framesAtOpen = world.frames;
	let resync = false;
	let switched = false;
	const trace: string[] = [];
	for (let i = 0; i < 30 && wait.kind === "opening"; i++) {
		const roll = next();
		let event: OpeningEvent;
		if (roll < 0.2) {
			// The host navigates (once) or reports the same url again.
			world.blank = world.blank && next() < 0.3;
			event = { kind: "state", blank: world.blank, loading: world.loading, tab: world.tab, frames: world.frames, now: world.now };
		} else if (roll < 0.4) {
			world.loading = next() < 0.6;
			event = { kind: "state", blank: world.blank, loading: world.loading, tab: world.tab, frames: world.frames, now: world.now };
		} else if (roll < 0.65) {
			world.frames += 1;
			event = { kind: "frame", frames: world.frames };
		} else if (roll < 0.75) {
			// The tab list names the active tab late (Cloud starts with none).
			if (world.tab === undefined) world.tab = "t1";
			event = { kind: "state", blank: world.blank, loading: world.loading, tab: world.tab, frames: world.frames, now: world.now };
		} else if (roll < 0.8) {
			// A real switch to another tab.
			world.tab = "t2";
			switched = switched || wait.tab !== undefined;
			event = { kind: "state", blank: world.blank, loading: world.loading, tab: world.tab, frames: world.frames, now: world.now };
		} else if (roll < 0.86) {
			// The stream reconnects; its first frame resends the one on screen.
			event = { kind: "reconnect", frames: world.frames };
		} else {
			world.now += Math.floor(next() * 6000);
			event = { kind: "tick", now: world.now };
		}
		const before = wait;
		wait = openingStep(wait, event);
		trace.push(JSON.stringify(event));
		// The frame a reconnect resends (the first after it) is never the new page's.
		const resentFrame = event.kind === "frame" && resync;
		if (event.kind === "reconnect") { resync = true; framesAtOpen = Math.max(framesAtOpen, event.frames); }
		if (event.kind === "state") {
			if (!event.blank && resync) leftBlankAt = Math.max(leftBlankAt ?? 0, event.frames);
			resync = false;
		}
		if (event.kind === "state" && !event.blank) {
			if (leftBlankAt === null) leftBlankAt = event.frames;
			if (event.loading) loadedAt = null;
			else if ((sawLoading || event.frames > framesAtOpen) && loadedAt === null) loadedAt = event.now;
			sawLoading ||= event.loading;
		}
		if (event.kind === "state" && event.blank) { leftBlankAt = null; sawLoading = false; loadedAt = null; }
		const where = `seed ${seed}: ${trace.slice(-8).join(" ")}`;
		if (wait.kind === "idle") {
			const newFrame = !resentFrame && leftBlankAt !== null && world.frames > leftBlankAt && event.kind === "frame";
			// Loaded, then no frame through the grace.
			const loaded = event.kind === "tick" && loadedAt !== null && world.now >= loadedAt + LOADED_GRACE_MS;
			const gaveUp = event.kind === "tick" && (world.now >= OPENING_CEILING_MS || (world.now >= OPENING_TIMEOUT_MS && (leftBlankAt === null || !world.loading)));
			// Stops only for: the new page's own frame, a load with no frame through the grace, the deadline (never over a still-loading page), or a real tab switch.
			expect(newFrame || loaded || gaveUp || switched, where).toBe(true);
			// Never shows the blank page's frame as the new page: a frame from before the url changed doesn't count.
			if (newFrame) expect(world.frames, where).toBeGreaterThan(leftBlankAt!);
		} else {
			// Never waits past a frame that arrived after the url left blank.
			if (event.kind === "frame" && !resentFrame && leftBlankAt !== null) expect(world.frames <= leftBlankAt, where).toBe(true);
		}
	}
}

describe("the wait after Open URL, under any order of host messages", () => {
	it("stops only for the new page's frame, a frameless load past the grace, the deadline or a tab switch, over 3000 seeds", () => {
		for (let seed = 1; seed <= 3000; seed++) checkOpeningWait(seed);
	}, 30_000);

	it("a frame in the same burst as the new url counts; one from before doesn't", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "frame", frames: 4 });
		expect(wait.kind).toBe("opening");
		wait = openingStep(wait, { kind: "state", blank: false, loading: true, tab: "t1", frames: 4, now: 0 });
		expect(wait.kind).toBe("opening");
		wait = openingStep(wait, { kind: "frame", frames: 5 });
		expect(wait.kind).toBe("idle");
	});

	it("a url reported not loading before its loading flag doesn't end the wait (Cloud sends them apart)", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "state", blank: false, loading: false, tab: "t1", frames: 3, now: 0 });
		expect(openingStep(wait, { kind: "tick", now: 5_000 }).kind).toBe("opening");
	});

	// On a Pixel 7 the host said loading, then loaded, then sent the page's first frame.
	it("a load ends the wait on the next frame, or with none after the grace", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "state", blank: false, loading: true, tab: "t1", frames: 3, now: 100 });
		wait = openingStep(wait, { kind: "state", blank: false, loading: false, tab: "t1", frames: 3, now: 200 });
		expect(wait.kind).toBe("opening");
		expect(openingStep(wait, { kind: "frame", frames: 4 }).kind).toBe("idle");
		expect(openingStep(wait, { kind: "tick", now: 200 + LOADED_GRACE_MS - 1 }).kind).toBe("opening");
		expect(openingStep(wait, { kind: "tick", now: 200 + LOADED_GRACE_MS }).kind).toBe("idle");
	});

	// Desktop: the frame comes before the state naming its URL, and a fast static page
	// may say loaded at once and send no second frame (identical JPEGs are dropped).
	it("a page whose frame came before its url, already loaded, ends after the grace, not the deadline", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "frame", frames: 4 });
		wait = openingStep(wait, { kind: "state", blank: false, loading: false, tab: "t1", frames: 4, now: 300 });
		expect(wait.kind).toBe("opening");
		expect(openingStep(wait, { kind: "tick", now: 300 + LOADED_GRACE_MS }).kind).toBe("idle");
	});

	it("a reconnect after the url changed doesn't let the resent blank frame end the wait", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "state", blank: false, loading: true, tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "reconnect", frames: 3 });
		// The new stream resends the frame on screen: still the blank page's.
		wait = openingStep(wait, { kind: "frame", frames: 4 });
		expect(wait.kind).toBe("opening");
		// After the new stream's first state, its next frame is the page's.
		wait = openingStep(wait, { kind: "state", blank: false, loading: true, tab: "t1", frames: 4, now: 0 });
		expect(openingStep(wait, { kind: "frame", frames: 5 }).kind).toBe("idle");
	});

	it("a refusal ends the wait, and the ceiling ends a page that never stops loading", () => {
		const opened = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		expect(openingStep(opened, { kind: "refused" }).kind).toBe("idle");
		const loading = openingStep(opened, { kind: "state", blank: false, loading: true, tab: "t1", frames: 3, now: 0 });
		expect(openingStep(loading, { kind: "tick", now: OPENING_CEILING_MS - 1 }).kind).toBe("opening");
		expect(openingStep(loading, { kind: "tick", now: OPENING_CEILING_MS }).kind).toBe("idle");
	});

	it("past the deadline a still-loading new page keeps waiting; a never-navigated tab gives up", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "state", blank: false, loading: true, tab: "t1", frames: 3, now: 0 });
		expect(openingStep(wait, { kind: "tick", now: 20_000 }).kind).toBe("opening");
		expect(openingStep(openingStep(idleWait, { kind: "open", tab: "t1", frames: 3, now: 0 }), { kind: "tick", now: 15_000 }).kind).toBe("idle");
	});

	it("adopts a tab named late, and only a real switch cancels", () => {
		let wait = openingStep(idleWait, { kind: "open", tab: undefined, frames: 3, now: 0 });
		wait = openingStep(wait, { kind: "state", blank: true, loading: false, tab: "t1", frames: 3, now: 0 });
		expect(wait).toMatchObject({ kind: "opening", tab: "t1" });
		expect(openingStep(wait, { kind: "state", blank: true, loading: false, tab: "t2", frames: 3, now: 0 }).kind).toBe("idle");
	});
});
