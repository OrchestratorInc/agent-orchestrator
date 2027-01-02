import { isValidElement, type ReactElement } from "react";
import { act, create, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Handlers = {
	onStatus: (status: string) => void;
	onTerminalResize: (id: string, cols: number, rows: number) => void;
	onTerminalData: (id: string, bytes: Uint8Array) => void;
	onTerminalExited: (id: string, code: number) => void;
};

const fixtures = vi.hoisted(() => {
	const interfaceSwitch = () => ({
		status: undefined as { supported?: boolean } | undefined,
		transition: undefined as Record<string, unknown> | undefined,
		loading: false,
		starting: false,
		cancelling: false,
		acknowledgingNotice: false,
		error: undefined as string | undefined,
		acknowledgeNoticeError: undefined as string | undefined,
		fetchFailed: false,
		start: vi.fn(async () => {}),
		cancel: vi.fn(async () => {}),
		acknowledgeNotice: vi.fn(async (_id: string) => {}),
		refresh: vi.fn(async () => undefined),
	});
	return {
		os: "ios" as "ios" | "android",
		params: { id: "worker-1" } as Record<string, string | undefined>,
		config: { host: "dev.local" } as { host: string },
		connection: "open",
		sessions: [] as Record<string, unknown>[],
		interfaceSwitch: interfaceSwitch(),
		freshInterfaceSwitch: interfaceSwitch,
		mux: undefined as { handlers: Handlers; sendInput: ReturnType<typeof vi.fn> } | undefined,
		xterm: { injectJavaScript: vi.fn(), write: vi.fn(), resize: vi.fn() },
		navigation: { setOptions: vi.fn(), addListener: () => () => {}, getState: () => undefined },
		router: { push: vi.fn(), back: vi.fn(), replace: vi.fn(), canGoBack: () => true },
		alert: vi.fn(),
		backOr: vi.fn(),
		getPreview: vi.fn(async (): Promise<{ entry: string; url: string } | null> => null),
		killSession: vi.fn(async () => {}),
		restore: vi.fn(async (_id: string) => {}),
		refresh: vi.fn(async () => {}),
		setWorkerRead: vi.fn(async (_id: string, _read: boolean, _replyAt?: string | null) => {}),
		focused: true,
	};
});

vi.mock("react-native", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	return {
		Alert: { alert: fixtures.alert },
		AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
		Keyboard: { addListener: () => ({ remove: () => {} }), dismiss: vi.fn() },
		LayoutAnimation: { configureNext: vi.fn(), Types: { keyboard: "keyboard" } },
		Platform: { get OS() { return fixtures.os; }, Version: "26.0" },
		StyleSheet: { create: (styles: object) => styles, absoluteFill: {}, hairlineWidth: 1 },
		Text: host("Text"),
		View: host("View"),
	};
});
vi.mock("expo-router", async () => {
	const React = await import("react");
	const host = (name: string) => ({ children, ...props }: { children?: React.ReactNode }) => React.createElement(name, props, children);
	const Toolbar = Object.assign(host("StackToolbar"), {
		Badge: host("StackToolbarBadge"),
		Button: host("StackToolbarButton"),
		Label: host("StackToolbarLabel"),
		Menu: host("StackToolbarMenu"),
		MenuAction: host("StackToolbarMenuAction"),
		View: host("StackToolbarView"),
	});
	return {
		Stack: { Toolbar },
		// Session-open timing only (useSessionContentShown); not exercised here.
		useFocusEffect: () => {},
		useIsFocused: () => fixtures.focused,
		useLocalSearchParams: () => fixtures.params,
		useNavigation: () => fixtures.navigation,
		useRoute: () => ({ key: "terminal" }),
		useRouter: () => fixtures.router,
	};
});
vi.mock("@fressh/react-native-xtermjs-webview", async () => {
	const React = await import("react");
	return { XtermJsWebView: (props: object) => React.createElement("XtermJsWebView", props) };
});
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) }));
vi.mock("../api", () => ({
	ApiError: class ApiError extends Error {},
	getPreview: fixtures.getPreview,
	getSessionDevice: vi.fn(async () => null),
	killSession: fixtures.killSession,
	killSessionReviewer: vi.fn(async () => {}),
	sendMessage: vi.fn(async () => {}),
}));
vi.mock("../config", () => ({ isConfigured: (config: { host: string }) => config.host.length > 0 }));
vi.mock("../theme", () => ({ terminalTheme: () => ({}) }));
vi.mock("../haptics", () => ({ haptics: { tap: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
// The real one waits a frame; the screen only needs both steps to have run.
vi.mock("../headerRightSwap", () => ({
	resetHeaderRightForSwap: (clear: () => void, ready: () => void) => {
		clear();
		ready();
		return () => {};
	},
}));
vi.mock("../mux", () => ({
	MuxClient: class {
		handlers: Handlers;
		connect = vi.fn();
		disconnect = vi.fn();
		openTerminal = vi.fn();
		resize = vi.fn();
		sendInput = vi.fn();
		constructor(_config: unknown, handlers: Handlers) {
			this.handlers = handlers;
			fixtures.mux = this;
		}
	},
}));
vi.mock("../native-header-items", () => ({ glassHeaderControl: () => ({}) }));
vi.mock("../store", () => {
	const currentApp = () => ({
		sessions: fixtures.sessions,
		orchestrators: [],
		restore: fixtures.restore,
		refresh: fixtures.refresh,
		setWorkerRead: fixtures.setWorkerRead,
		config: fixtures.config,
		connection: fixtures.connection,
	});
	return {
		useApp: currentApp,
		useAppSnapshot: () => currentApp,
		useAppSelector: <T,>(selector: (state: ReturnType<typeof currentApp>) => T) => selector(currentApp()),
	};
});
vi.mock("../voice/useVoiceInput", () => ({ useVoiceInput: () => ({ state: "idle", partial: "", mode: "hold", error: undefined }) }));
vi.mock("../ThemeProvider", () => {
	const theme = new Proxy({}, { get: (_target, key) => `#${String(key)}` });
	return {
		useTheme: () => theme,
		useThemedStyles: (factory: (value: unknown) => unknown) => factory(theme),
		useThemeState: () => ({ scheme: "dark", style: "graphite" }),
	};
});
vi.mock("../chat/api", () => ({ closeShellTerminal: vi.fn(async () => {}) }));
vi.mock("./useInterfaceTransition", async () => ({
	...(await vi.importActual<typeof import("./interfaceTransition")>("./interfaceTransition")),
	useInterfaceTransition: () => fixtures.interfaceSwitch,
}));
vi.mock("../backNavigation", () => ({ backOr: fixtures.backOr }));
vi.mock("../Spinner", async () => {
	const React = await import("react");
	return { Spinner: (props: object) => React.createElement("Spinner", props) };
});
vi.mock("../AppSymbol", async () => {
	const React = await import("react");
	return { AppSymbol: (props: object) => React.createElement("AppSymbol", props) };
});
vi.mock("../ui", async () => {
	const React = await import("react");
	return {
		Button: (props: object) => React.createElement("Button", props),
		EmptyState: (props: object) => React.createElement("EmptyState", props),
	};
});
vi.mock("./Composer", async () => {
	const React = await import("react");
	return { Composer: (props: object) => React.createElement("Composer", props) };
});
vi.mock("./KeyRow", async () => {
	const React = await import("react");
	return { KeyRow: (props: object) => React.createElement("KeyRow", props) };
});
vi.mock("./ScrollTopButton", async () => {
	const React = await import("react");
	return { ScrollTopButton: (props: object) => React.createElement("ScrollTopButton", props) };
});
vi.mock("./TerminalNotice", async () => {
	const React = await import("react");
	return {
		TerminalNotice: (props: object) => React.createElement("TerminalNotice", props),
		TerminalNoticeHost: (props: object) => React.createElement("TerminalNoticeHost", props),
	};
});
vi.mock("./InterfaceSwitchConfirm", async () => {
	const React = await import("react");
	return { InterfaceSwitchConfirm: (props: object) => React.createElement("InterfaceSwitchConfirm", props) };
});
vi.mock("./NoticeDismissButton", async () => {
	const React = await import("react");
	return { NoticeDismissButton: (props: object) => React.createElement("NoticeDismissButton", props) };
});

import TerminalScreen from "./TerminalSessionScreen";
import { InterfaceSwitchCard } from "./InterfaceSwitchCard";
import { INTERFACE_HANDOFF_WAIT_MS } from "./useInterfaceHandoff";
import { TERMINAL_PAINT_WAIT_MS } from "./terminalPaint";
import { ARCHIVE_SESSION_CONFIRM } from "../worker-action-model";
import { ApiError, sendMessage } from "../api";
import { AWAITING_DECISION } from "./sendRoute";
import { MOBILE_EVENTS } from "../telemetry/events";
import { setMessageSentSink } from "../telemetry/messagesSent";
import { beginRestore, endRestore } from "../archive/restoreGate";

let renderer: ReactTestRenderer | undefined;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixtures.os = "ios";
	fixtures.params = { id: "worker-1" };
	fixtures.focused = true;
	fixtures.setWorkerRead.mockClear();
	fixtures.config = { host: "dev.local" };
	fixtures.connection = "open";
	fixtures.sessions = [{ id: "worker-1", projectId: "project-1", status: "working", activity: "idle" }];
	fixtures.interfaceSwitch = fixtures.freshInterfaceSwitch();
	fixtures.mux = undefined;
	fixtures.getPreview.mockReset().mockResolvedValue(null);
	fixtures.killSession.mockReset().mockResolvedValue(undefined);
	fixtures.restore.mockReset().mockResolvedValue(undefined);
	fixtures.refresh.mockReset().mockResolvedValue(undefined);
	for (const fn of [fixtures.alert, fixtures.backOr, fixtures.xterm.injectJavaScript, fixtures.navigation.setOptions, fixtures.router.push]) fn.mockReset();
	const error = console.error;
	vi.spyOn(console, "error").mockImplementation((...args) => {
		if (String(args[0]).startsWith("react-test-renderer is deprecated")) return;
		error(...args);
	});
});

afterEach(async () => {
	if (renderer) await act(async () => renderer?.unmount());
	renderer = undefined;
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function mount() {
	await act(async () => {
		renderer = create(<TerminalScreen />, {
			createNodeMock: (element) => (element.type === "XtermJsWebView" ? fixtures.xterm : null),
		});
	});
}

/** The daemon reports the shared grid, as it does once the terminal is attached. */
async function attachGrid(cols: number, rows: number) {
	await act(async () => fixtures.mux!.handlers.onTerminalResize("worker-1", cols, rows));
}

const find = (type: string) => renderer!.root.findAllByType(type as never);
const toolbarButtons = () => find("StackToolbarButton");
const rootMenu = () => find("StackToolbarMenu").find((menu) => menu.props.accessibilityLabel === "Terminal actions");
const elements = (children: unknown): ReactElement<Record<string, unknown>>[] =>
	Array.isArray(children)
		? children.flatMap(elements)
		: isValidElement<Record<string, unknown>>(children) ? [children] : [];
/** An inline section's rows, through any section nested in it (the iOS view row). */
const rows = (item: ReactElement<Record<string, unknown>>): ReactElement<Record<string, unknown>>[] => (item.props.inline ? elements(item.props.children).flatMap(rows) : [item]);
const menuText = (items: ReactElement<Record<string, unknown>>[]) => items.map((item) => (item.props.inline ? rows(item).map((inner) => inner.props.children) : item.props.children));
const action = (menu: ReactTestInstance, label: string) =>
	elements(menu.props.children)
		.flatMap(rows)
		.find((item) => item.props.children === label)!;

describe("the terminal screen's header", () => {
	// The bar holds only "⋯", as Chat's does; everything else is in its menu.
	it.each([
		["ios", ["Terminal actions", "Switch to Chat", "Preview", "Files", ["Smaller", "Larger", "Fit width"], ["Archive session"]]],
		["android", ["Switch to Chat", "Preview", "Files", ["Smaller", "Larger", "Fit width"], ["Archive session"]]],
	] as const)("keeps only the actions menu in the bar on %s", async (os, layout) => {
		fixtures.os = os;
		await mount();
		await attachGrid(120, 40);
		expect(toolbarButtons()).toHaveLength(0);
		const menu = rootMenu()!;
		expect(menuText(elements(menu.props.children))).toEqual(layout);
		expect(action(menu, "Switch to Chat").props.subtitle).toBe("Not ready yet");
		expect(action(menu, "Archive session").props.destructive).toBe(true);
	});

	it("zooms only the phone's viewport from the menu", async () => {
		await mount();
		await attachGrid(120, 40);
		act(() => (action(rootMenu()!, "Smaller").props.onPress as () => void)());
		act(() => (action(rootMenu()!, "Larger").props.onPress as () => void)());
		act(() => (action(rootMenu()!, "Fit width").props.onPress as () => void)());
		expect(fixtures.xterm.injectJavaScript.mock.calls.map(([script]) => script)).toEqual([
			"window.__aoAdjustTerminalZoom(-1); true;",
			"window.__aoAdjustTerminalZoom(1); true;",
			"window.__aoFitTerminalWidth(); true;",
		]);
	});

	it("opens the preview and the session's files from the menu", async () => {
		await mount();
		act(() => (action(rootMenu()!, "Preview").props.onPress as () => void)());
		expect(fixtures.router.push.mock.calls.at(-1)![0]).toMatchObject({ pathname: "/preview/[id]", params: { id: "worker-1" } });
		act(() => (action(rootMenu()!, "Files").props.onPress as () => void)());
		expect(JSON.stringify(fixtures.router.push.mock.calls.at(-1)![0])).toContain("worker-1");
	});

	it("says a preview is ready, but not for a repo README", async () => {
		fixtures.getPreview.mockResolvedValue({ entry: "dist/index.html", url: "http://dev.local/preview" });
		await mount();
		expect(action(rootMenu()!, "Preview").props.subtitle).toBe("Ready to open");
		await act(async () => renderer!.unmount());
		fixtures.getPreview.mockResolvedValue({ entry: "README.md", url: "http://dev.local/preview" });
		await mount();
		expect(action(rootMenu()!, "Preview").props.subtitle).toBeUndefined();
	});

	it("holds the switch to Chat while it starts", async () => {
		fixtures.interfaceSwitch.starting = true;
		await mount();
		expect(action(rootMenu()!, "Switching to Chat…").props.disabled).toBe(true);
	});

	it("offers a worktree shell only its view and Close shell", async () => {
		fixtures.params = { handleId: "shell-1", sessionId: "worker-1" };
		await mount();
		expect(menuText(elements(rootMenu()!.props.children))).toEqual(["Terminal actions", ["Smaller", "Larger", "Fit width"], ["Close shell"]]);
	});
});

describe("the terminal screen's read state", () => {
	const unread = { id: "worker-1", projectId: "project-1", status: "idle", activity: "idle", unread: true, replyAt: "2026-12-15T10:00:00Z" };

	it("marks an unread worker read once its terminal is live in front", async () => {
		fixtures.sessions = [unread];
		await mount();
		expect(fixtures.setWorkerRead).not.toHaveBeenCalled();
		await act(async () => fixtures.mux!.handlers.onStatus("open"));
		expect(fixtures.setWorkerRead).toHaveBeenCalledWith("worker-1", true, "2026-12-15T10:00:00Z");
	});

	it("leaves it unread while the terminal can't connect", async () => {
		fixtures.sessions = [unread];
		await mount();
		await act(async () => fixtures.mux!.handlers.onStatus("error"));
		expect(fixtures.setWorkerRead).not.toHaveBeenCalled();
	});

	it("leaves it unread while another screen covers it", async () => {
		fixtures.sessions = [unread];
		fixtures.focused = false;
		await mount();
		expect(fixtures.setWorkerRead).not.toHaveBeenCalled();
	});

	it("leaves the worker alone from one of its worktree shells", async () => {
		fixtures.sessions = [unread];
		fixtures.params = { handleId: "shell-1", sessionId: "worker-1" };
		await mount();
		expect(fixtures.setWorkerRead).not.toHaveBeenCalled();
	});
});

describe("the terminal screen without a paired machine", () => {
	it("offers no menu, since there is nothing to zoom or archive", async () => {
		fixtures.config = { host: "" };
		await mount();
		expect(find("EmptyState")[0].props.title).toBe("No machine paired");
		expect(find("StackToolbarMenu")).toHaveLength(0);
		expect(find("TerminalNotice")).toHaveLength(0);
		expect(fixtures.mux).toBeUndefined();
	});
});

describe("the terminal screen's notices", () => {
	it("reports a failed archive on the notice row", async () => {
		fixtures.killSession.mockRejectedValue(new Error("The daemon refused."));
		await mount();
		await attachGrid(120, 40);
		act(() => (action(rootMenu()!, "Archive session").props.onPress as () => void)());
		const [title, , buttons] = fixtures.alert.mock.calls[0] as [string, string, { style: string; onPress?: () => Promise<void> }[]];
		expect(title).toBe(ARCHIVE_SESSION_CONFIRM.title);
		await act(async () => buttons.find((button) => button.style === "destructive")!.onPress!());
		expect(find("TerminalNotice")[0].props.notice).toMatchObject({ text: "Couldn't archive the session. The daemon refused.", tone: "error" });
		expect(find("TerminalNoticeHost")[0].props.notice).toMatchObject({ tone: "error" });
		expect(fixtures.backOr).not.toHaveBeenCalled();
	});

	it("names the interface-switch notice's close button and shows it busy", async () => {
		fixtures.interfaceSwitch.transition = { id: "transition-1", phase: "failed", errorDetail: "Chat could not start." };
		fixtures.interfaceSwitch.acknowledgingNotice = true;
		await mount();
		const close = find("NoticeDismissButton")[0];
		expect(close.props).toMatchObject({ accessibilityLabel: "Dismiss interface switch error", busy: true });
		act(() => (close.props.onPress as () => void)());
		expect(fixtures.interfaceSwitch.acknowledgeNotice).toHaveBeenCalledWith("transition-1");
	});
});

describe("the terminal grid's overlays", () => {
	const webView = () => find("XtermJsWebView")[0];

	it("floats the scroll-to-top button while the WebView says there is older output", async () => {
		await mount();
		expect(find("ScrollTopButton")).toHaveLength(0);
		act(() => webView().props.logger.log("debug", "AO_SCROLLTOP 1"));
		act(() => find("ScrollTopButton")[0].props.onPress());
		expect(fixtures.xterm.injectJavaScript).toHaveBeenCalledWith("window.__aoScrollTop(); true;");
		act(() => webView().props.logger.log("debug", "AO_SCROLLTOP 0"));
		expect(find("ScrollTopButton")).toHaveLength(0);
	});

	it("keeps explaining a crashed terminal view, with a way out", async () => {
		await mount();
		act(() => webView().props.logger.log("debug", "AO_SCROLLTOP 1"));
		act(() => webView().props.webViewOptions.onRenderProcessGone());
		const alert = find("View").find((view) => view.props.accessibilityRole === "alert")!;
		const state = alert.findByType("EmptyState" as never);
		expect(state.props.title).toBe("The terminal view stopped working");
		expect(find("ScrollTopButton")).toHaveLength(0);
		expect(find("TerminalNotice")[0].props.notice).toBeNull();
		act(() => (state.props.action as ReactElement<{ title: string; onPress: () => void }>).props.onPress());
		expect(fixtures.backOr).toHaveBeenCalledWith(fixtures.router);
	});
});

describe("opening and leaving the terminal", () => {
	const texts = () => find("Text").map((text) => text.props.children);
	const output = async (text: string) => {
		await act(async () => fixtures.mux!.handlers.onTerminalData("worker-1", new TextEncoder().encode(text)));
	};
	const titles = () => find("EmptyState").map((state) => state.props.title);
	// The WebView's xterm is up: output reaches the screen from here on.
	const xtermReady = async () => {
		await act(async () => (find("XtermJsWebView")[0].props as { onInitialized: () => void }).onInitialized());
	};

	it("holds a loader over the empty grid until the terminal first draws", async () => {
		await mount();
		await xtermReady();
		expect(texts()).toContain("Connecting…");
		await act(async () => fixtures.mux!.handlers.onStatus("open"));
		expect(texts()).toContain("Starting terminal…");
		// The attach handshake and a blank repaint draw nothing yet.
		await output("\x1bc\x1b[?1049h\x1b[2J\x1b[H");
		expect(texts()).toContain("Starting terminal…");
		await output("> ready");
		expect(texts()).not.toContain("Starting terminal…");
	});

	// Output can arrive while the WebView is still coming up; it is not on screen until drained.
	it("keeps the loader until output held for the xterm is drawn", async () => {
		await mount();
		await act(async () => fixtures.mux!.handlers.onStatus("open"));
		await output("> ready");
		expect(texts()).toContain("Starting terminal…");
		await xtermReady();
		expect(texts()).not.toContain("Starting terminal…");
	});

	it("keeps the switch card up, not a terminated session, while the switch stops the terminal", async () => {
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "source_stopping", targetMode: "chat" };
		await mount();
		await act(async () => fixtures.mux!.handlers.onTerminalExited("worker-1", 0));
		expect(find(InterfaceSwitchCard as never)).toHaveLength(1);
		expect(titles()).not.toContain("Session terminated");
		expect(find("TerminalNotice")[0].props.notice).toBeNull();

		// Finished on the daemon, but the route has not swapped to Chat yet.
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "completed", targetMode: "chat" };
		await act(async () => renderer!.update(<TerminalScreen />));
		const card = find(InterfaceSwitchCard as never);
		expect(card).toHaveLength(1);
		expect(card[0].props.message).toBe("Chat is ready. Opening it now.");
		expect(titles()).not.toContain("Session terminated");
	});

	it("offers Retry once a finished switch has waited too long for the route", async () => {
		vi.useFakeTimers();
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "activating", targetMode: "chat" };
		await mount();
		fixtures.interfaceSwitch.transition = { id: "t-1", phase: "completed", targetMode: "chat" };
		await act(async () => renderer!.update(<TerminalScreen />));
		expect(find(InterfaceSwitchCard as never)[0].props).toMatchObject({ title: "Switching to Chat", retryable: false });

		await act(async () => { vi.advanceTimersByTime(INTERFACE_HANDOFF_WAIT_MS); });
		const card = find(InterfaceSwitchCard as never);
		expect(card).toHaveLength(1);
		expect(card[0].props).toMatchObject({ title: "Chat is ready", ready: true, retryable: true });
		expect(titles()).not.toContain("Session terminated");
		await act(async () => (card[0].props.onRetry as () => void)());
		expect(fixtures.refresh).toHaveBeenCalledTimes(1);
	});

	it("holds the loader again for the agent a Restore brings back", async () => {
		vi.useFakeTimers();
		await mount();
		await xtermReady();
		await act(async () => fixtures.mux!.handlers.onStatus("open"));
		await output("> ready");
		expect(texts()).not.toContain("Starting terminal…");
		await act(async () => { vi.advanceTimersByTime(TERMINAL_PAINT_WAIT_MS - 1_000); });
		await act(async () => fixtures.mux!.handlers.onTerminalExited("worker-1", 1));
		const restore = find("EmptyState").find((state) => state.props.title === "Session terminated")!;
		await act(async () => (restore.props.action as ReactElement<{ onPress: () => void }>).props.onPress());
		expect(fixtures.restore).toHaveBeenCalledWith("worker-1");
		expect(texts()).toContain("Starting terminal…");
		// The wait restarts with the restore, rather than running out from mount.
		await act(async () => { vi.advanceTimersByTime(TERMINAL_PAINT_WAIT_MS - 1); });
		expect(texts()).toContain("Starting terminal…");
		await output("\x1b(B\x1b[m");
		expect(texts()).toContain("Starting terminal…");
		await output("> back");
		expect(texts()).not.toContain("Starting terminal…");
	});

	it("holds Restore while the machine is offline or another Restore runs", async () => {
		const restoreButton = () => (find("EmptyState").find((state) => state.props.title === "Session terminated")!.props.action as ReactElement<{ disabled: boolean; onPress: () => void }>).props;
		fixtures.connection = "closed";
		await mount();
		await act(async () => fixtures.mux!.handlers.onTerminalExited("worker-1", 1));
		expect(restoreButton().disabled).toBe(true);
		await act(async () => restoreButton().onPress());

		fixtures.connection = "open";
		await act(async () => { beginRestore("other"); });
		expect(restoreButton().disabled).toBe(true);
		await act(async () => restoreButton().onPress());
		expect(fixtures.restore).not.toHaveBeenCalled();

		await act(async () => endRestore("other"));
		expect(restoreButton().disabled).toBe(false);
		await act(async () => restoreButton().onPress());
		expect(fixtures.restore).toHaveBeenCalledTimes(1);
		expect(beginRestore("next")).toBe(true);
		endRestore("next");
	});

	it("still reports a terminal that exited on its own", async () => {
		await mount();
		await act(async () => fixtures.mux!.handlers.onTerminalExited("worker-1", 1));
		expect(titles()).toContain("Session terminated");
		expect(find("TerminalNotice")[0].props.notice).not.toBeNull();
	});

	it("does not resurrect the card for a switch that completed before this visit", async () => {
		fixtures.interfaceSwitch.transition = { id: "t-0", phase: "completed", targetMode: "chat" };
		await mount();
		expect(find(InterfaceSwitchCard as never)).toHaveLength(0);
	});
});

// The composer waits for the field to settle before it calls the send it took at the tap.
it("keeps the text for a terminal that closed while the field settled", async () => {
	await mount();
	await act(async () => fixtures.mux!.handlers.onStatus("open"));
	const composer = () => find("Composer")[0].props as { onChangeText(text: string): void; onTargetChange(target: string): void; onSend(text: string): Promise<void>; value: string };
	await act(async () => composer().onTargetChange("terminal"));
	await act(async () => composer().onChangeText("ls"));
	const send = composer().onSend;
	await act(async () => fixtures.mux!.handlers.onStatus("closed"));
	await act(async () => send("ls"));
	expect(fixtures.mux!.sendInput).not.toHaveBeenCalled();
	expect(composer().value).toBe("ls");
});

describe("messages sent from the terminal's composer", () => {
	const sink = vi.fn();
	const composer = () => find("Composer")[0].props as { onChangeText(text: string): void; onTargetChange(target: string): void; onSend(text: string): Promise<void>; value: string };
	const counted = (outcome: "succeeded" | "failed") => [MOBILE_EVENTS.messageSent, { mode: "tui", outcome }];
	beforeEach(() => { sink.mockReset(); setMessageSentSink(sink); });
	afterEach(() => setMessageSentSink(null));

	it.each(["agent", "reroute"] as const)("preserves edits while waiting for %s delivery", async (route) => {
		await mount();
		await act(async () => fixtures.mux!.handlers.onStatus("open"));
		const delivery = Promise.withResolvers<void>();
		vi.mocked(sendMessage).mockReturnValueOnce(delivery.promise);
		act(() => composer().onChangeText("first"));
		let pending!: Promise<void>;
		act(() => { pending = composer().onSend(composer().value); });
		act(() => composer().onChangeText("replacement"));
		if (route === "agent") act(() => composer().onChangeText("first"));
		await act(async () => {
			if (route === "reroute") delivery.reject(Object.assign(new ApiError(409, "paused"), { code: AWAITING_DECISION }));
			else delivery.resolve();
			await pending;
		});
		expect(fixtures.mux!.sendInput).toHaveBeenCalledTimes(route === "reroute" ? 1 : 0);
		expect(composer().value).toBe(route === "agent" ? "first" : "replacement");
		await act(async () => composer().onSend(composer().value));
		expect(composer().value).toBe("");
	});

	it("counts one delivered to the agent, and one the machine refused", async () => {
		await mount();
		await act(async () => composer().onSend("run the tests"));
		vi.mocked(sendMessage).mockRejectedValueOnce(new Error("refused"));
		await act(async () => composer().onSend("run the tests"));
		expect(sink.mock.calls).toEqual([counted("succeeded"), counted("failed")]);
		expect(JSON.stringify(sink.mock.calls)).not.toContain("run the tests");
	});

	it("counts one typed into the terminal, and one with no terminal open to take it", async () => {
		await mount();
		await act(async () => fixtures.mux!.handlers.onStatus("open"));
		await act(async () => composer().onTargetChange("terminal"));
		await act(async () => composer().onSend("ls"));
		expect(fixtures.mux!.sendInput).toHaveBeenCalledTimes(1);
		await act(async () => fixtures.mux!.handlers.onStatus("closed"));
		await act(async () => composer().onSend("ls"));
		expect(sink.mock.calls).toEqual([counted("succeeded"), counted("failed")]);
	});
});
