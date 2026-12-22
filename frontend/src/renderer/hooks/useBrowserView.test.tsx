import {
	resetClosedTabsForTest,
	resetNativeViewCacheForTest,
	resetConsumedPreviewTriggersForTest,
	useBrowserView,
	type BrowserNavState,
} from "./useBrowserView";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OPEN_BROWSER_OVERLAY_SELECTOR } from "../lib/dom-selectors";
import { aoBridge } from "../lib/bridge";
import { INSPECTOR_SWEEP_START } from "../lib/inspector-width";

type BrowserTabsState = import("../../main/browser-view-host").BrowserTabsState;
type Listener = (state: BrowserNavState) => void;
type TabsListener = (state: BrowserTabsState) => void;
type DevToolsListener = (state: import("../../main/browser-view-host").BrowserDevToolsState) => void;
type ActivityListener = (state: import("../../main/browser-view-host").BrowserAgentActivityState) => void;
type ProfileListener = (state: import("../../shared/browser-profiles").BrowserProfileViewState) => void;
type AnnotationStateListener = (state: import("../../shared/browser-annotations").BrowserAnnotationStatePayload) => void;

function createSlot(rect: Partial<DOMRect> = {}) {
	const slot = document.createElement("div");
	document.body.appendChild(slot);
	slot.getBoundingClientRect = vi.fn(() => ({
		x: 12,
		y: 34,
		width: 320,
		height: 240,
		top: 34,
		right: 332,
		bottom: 274,
		left: 12,
		toJSON: () => ({}),
		...rect,
	}));
	return slot;
}

function setupBridge() {
	const listeners = new Set<Listener>();
	const tabsListeners = new Set<TabsListener>();
	const devtoolsListeners = new Set<DevToolsListener>();
	const activityListeners = new Set<ActivityListener>();
	const profileListeners = new Set<ProfileListener>();
	const annotationStateListeners = new Set<AnnotationStateListener>();
	const bridge = {
		nativeCompositionEnabled: false,
		stateFor(viewId: string): BrowserNavState {
			return {
				viewId,
				url: "",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			};
		},
		ensure: vi.fn(async (sessionId: string): Promise<BrowserNavState> => ({
			viewId: `42:${sessionId}`,
			url: "",
			title: "",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		})),
		setBounds: vi.fn(),
		onBoundsApplied: vi.fn(() => () => undefined),
		setOverlayOpen: vi.fn(),
		navigate: vi.fn(async ({ viewId }: { viewId: string; url: string; preview?: boolean }) => bridge.stateFor(viewId)),
		clear: vi.fn(async (viewId: string) => bridge.stateFor(viewId)),
		goBack: vi.fn(async (viewId: string) => bridge.stateFor(viewId)),
		goForward: vi.fn(async (viewId: string) => bridge.stateFor(viewId)),
		reload: vi.fn(async (viewId: string) => bridge.stateFor(viewId)),
		stop: vi.fn(async (viewId: string) => bridge.stateFor(viewId)),
		getTabs: vi.fn(async (viewId: string) => ({
			viewId,
			activeTabId: "t1",
			tabs: [{ id: "t1", url: "", title: "", active: true }],
		})),
		selectTab: vi.fn(async ({ viewId, tabId }: { viewId: string; tabId: string }) => ({
			viewId,
			activeTabId: tabId,
			tabs: [
				{
					id: tabId,
					url: "http://localhost:4173/",
					title: "Selected",
					active: true,
				},
			],
		})),
		closeTab: vi.fn(async ({ viewId }: { viewId: string; tabId: string }) => ({
			viewId,
			activeTabId: "t1",
			tabs: [
				{
					id: "t1",
					url: "http://localhost:3000/",
					title: "First",
					active: true,
				},
			],
		})),
		detachAgentTabs: vi.fn(async (viewId: string) => ({
			viewId,
			activeTabId: "t1",
			tabs: [{ id: "t1", url: "", title: "", active: true }],
		})),
		muteTab: vi.fn(async ({ viewId, tabId, muted }: { viewId: string; tabId: string; muted: boolean }) => ({
			viewId,
			activeTabId: "t1",
			tabs: [
				{
					id: tabId,
					url: "http://localhost:3000/",
					title: "First",
					active: true,
					muted,
				},
			],
		})),
		openTab: vi.fn(async ({ viewId }: { viewId: string; url?: string }) => ({
			viewId,
			activeTabId: "t2",
			tabs: [
				{
					id: "t1",
					url: "http://localhost:3000/",
					title: "First",
					active: false,
				},
				{ id: "t2", url: "", title: "", active: true },
			],
		})),
		notifyPanelUsed: vi.fn(),
		notifyPanelBlur: vi.fn(),
		onUsage: vi.fn(() => () => undefined),
		onFocusLocation: vi.fn(() => () => undefined),
		getFindState: vi.fn(async (viewId: string) => ({
			viewId, tabId: "t1", query: "", activeMatchOrdinal: 0, matches: 0, finalUpdate: true,
		})),
		findInPage: vi.fn(async ({ viewId, query }: { viewId: string; query: string }) => ({
			viewId, tabId: "t1", query, activeMatchOrdinal: 1, matches: 1, finalUpdate: true,
		})),
		stopFindInPage: vi.fn(async ({ viewId }: { viewId: string }) => ({
			viewId, tabId: "t1", query: "", activeMatchOrdinal: 0, matches: 0, finalUpdate: true,
		})),
		onFindOpen: vi.fn(() => () => undefined),
		onReopenClosedTab: vi.fn(() => () => undefined),
		onClosePanel: vi.fn(() => () => undefined),
		devtools: vi.fn(
			async ({ viewId, operation, placement }: {
				viewId: string;
				operation: "open" | "close" | "setPlacement";
				placement?: "right" | "bottom" | "left" | "undocked";
			}) => ({
				viewId,
				open: operation !== "close",
				activeTabId: "t1",
				placement: placement ?? "undocked",
			}),
		),
		getProfile: vi.fn(async (viewId: string): Promise<import("../../shared/browser-profiles").BrowserProfileViewState> => ({
			viewId,
			profileId: null,
			temporary: true,
		})),
		showProfileMenu: vi.fn(),
		selectProfile: vi.fn(),
		reconnectRuntime: vi.fn(async () => undefined),
		getRuntimeState: vi.fn(async () => ({ connected: false, connecting: false, rejected: false })),
		historySuggestions: vi.fn(async () => []),
		historyFavicon: vi.fn(async () => undefined),
		userBrowser: vi.fn(async () => ({ name: "Chrome", chrome: true })),
		openInUserBrowser: vi.fn(async () => ({ name: "Chrome", chrome: true })),
		captureScreenshot: vi.fn(async () => undefined),
		downloads: {
			list: vi.fn(async () => ({ downloads: [] })),
			action: vi.fn(async () => ({ downloads: [] })),
			clear: vi.fn(async () => ({ downloads: [] })),
			onChanged: vi.fn(() => () => { /* no-op test subscription */ }),
		},
		destroy: vi.fn(),
		setAnnotationMode: vi.fn(async () => undefined),
		completeAnnotation: vi.fn(async () => undefined),
		discardAnnotations: vi.fn(async () => undefined),
		annotationAction: vi.fn(async () => undefined),
		onNavState: vi.fn((listener: Listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		}),
		onFindState: vi.fn(() => () => undefined),
		onPageFocus: vi.fn(() => () => undefined),
		onTabsState: vi.fn((listener: TabsListener) => {
			tabsListeners.add(listener);
			return () => tabsListeners.delete(listener);
		}),
		onDevToolsState: vi.fn((listener: DevToolsListener) => {
			devtoolsListeners.add(listener);
			return () => devtoolsListeners.delete(listener);
		}),
		onAgentActivity: vi.fn((listener: ActivityListener) => {
			activityListeners.add(listener);
			return () => activityListeners.delete(listener);
		}),
		onRuntimeState: vi.fn(() => () => undefined),
		onProfileState: vi.fn((listener: ProfileListener) => {
			profileListeners.add(listener);
			return () => profileListeners.delete(listener);
		}),
		onProfileManage: vi.fn(() => () => undefined),
		onProfileSwitchConfirm: vi.fn(() => () => undefined),
		onProfileSwitchFailed: vi.fn(() => () => undefined),
		onAnnotationSubmit: vi.fn(() => () => undefined),
		onAnnotationCancel: vi.fn(() => () => undefined),
		onAnnotationState: vi.fn((listener: AnnotationStateListener) => {
			annotationStateListeners.add(listener);
			return () => annotationStateListeners.delete(listener);
		}),
		emit(state: BrowserNavState) {
			listeners.forEach((listener) => listener(state));
		},
		emitTabs(state: Parameters<TabsListener>[0]) {
			tabsListeners.forEach((listener) => listener(state));
		},
		emitDevTools(state: Parameters<DevToolsListener>[0]) {
			devtoolsListeners.forEach((listener) => listener(state));
		},
		emitActivity(state: Parameters<ActivityListener>[0]) {
			activityListeners.forEach((listener) => listener(state));
		},
		emitProfile(state: Parameters<ProfileListener>[0]) {
			profileListeners.forEach((listener) => listener(state));
		},
		emitAnnotationState(state: Parameters<AnnotationStateListener>[0]) {
			annotationStateListeners.forEach((listener) => listener(state));
		},
	};
	window.ao = { ...window.ao!, browser: bridge };
	return bridge;
}

// jsdom does not implement the Fullscreen API, so `document.fullscreenElement`
// has no property descriptor to spy on. Define it directly, and clear it after
// each test so state never leaks between cases.
function setFullscreenElement(element: Element | null): void {
	Object.defineProperty(document, "fullscreenElement", {
		configurable: true,
		get: () => element,
	});
}

describe("useBrowserView", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		setFullscreenElement(null);
		document.body.replaceChildren();
		resetConsumedPreviewTriggersForTest();
		resetClosedTabsForTest();
		resetNativeViewCacheForTest();
	});

	it("ensures a scoped browser view and reports the measured slot bounds", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		// Simulate the real IPC flow: after ensure, a navigate call sends a nav
		// state with a URL so the positioning effect considers the view visible.
		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "http://localhost:3000/",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
		);
		act(() => result.current.slotRef(slot));

		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({
				viewId: "42:sess-1",
				rect: { x: 12, y: 34, width: 320, height: 240 },
				visible: true,
			})),
		);
		const revisions = bridge.setBounds.mock.calls.map(([input]) => input.revision);
		expect(
			revisions.every(
				(revision, index) => Number.isSafeInteger(revision) && (index === 0 || revision > revisions[index - 1]!),
			),
		).toBe(true);
		expect(result.current.viewId).toBe("42:sess-1");
	});

	it("publishes the page's rect in an opaque window too, for the chrome fill to leave out", async () => {
		const bridge = setupBridge();
		const shell = document.createElement("div");
		shell.className = "app-shell-root";
		const slot = createSlot();
		document.body.appendChild(shell);
		const { result, unmount } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		act(() => bridge.emit({ ...bridge.stateFor("42:sess-1"), url: "http://localhost:3000/" }));
		act(() => result.current.slotRef(slot));

		await waitFor(() => expect(document.documentElement).toHaveAttribute("data-browser-hole", "true"));
		expect(shell.style.getPropertyValue("--browser-hole-x")).toBe("12px");
		expect(shell.style.getPropertyValue("--browser-hole-h")).toBe("240px");
		unmount();
		expect(document.documentElement).not.toHaveAttribute("data-browser-hole");
	});

	it("marks only agent commands whose start this session saw", async () => {
		const bridge = setupBridge();
		const { result, rerender } = renderHook(
			({ sessionId }) => useBrowserView({ sessionId, active: true, poppedOut: false }),
			{ initialProps: { sessionId: "sess-1" } },
		);
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		act(() => bridge.emitActivity({ viewId: "42:sess-1", active: true, action: "open", phase: "started", commandId: "seen" }));
		act(() => bridge.emitActivity({ viewId: "42:sess-1", active: false, action: "open", phase: "finished", commandId: "seen" }));
		expect(result.current.agentBrowserActivity).toMatchObject({ commandId: "seen", phase: "finished", startObserved: true });

		// Started while the user was on another session: only the finish arrives here.
		act(() => bridge.emitActivity({ viewId: "42:sess-1", active: false, action: "open", phase: "finished", commandId: "unseen" }));
		expect(result.current.agentBrowserActivity).toMatchObject({ commandId: "unseen", startObserved: false });

		// A start seen before switching away does not carry over to a later visit.
		act(() => bridge.emitActivity({ viewId: "42:sess-1", active: true, action: "open", phase: "started", commandId: "left" }));
		rerender({ sessionId: "sess-2" });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-2"));
		rerender({ sessionId: "sess-1" });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() => bridge.emitActivity({ viewId: "42:sess-1", active: false, action: "open", phase: "finished", commandId: "left" }));
		expect(result.current.agentBrowserActivity).toMatchObject({ commandId: "left", startObserved: false });
	});

	it("keeps the same model across renders until its state changes", async () => {
		setupBridge();
		const { result, rerender } = renderHook(
			({ sessionId }) => useBrowserView({ sessionId, active: true, poppedOut: false }),
			{ initialProps: { sessionId: "sess-1" } },
		);
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		await act(async () => {});
		const settled = result.current;

		// A parent render with nothing new hands the panel the same object.
		rerender({ sessionId: "sess-1" });
		expect(result.current).toBe(settled);

		rerender({ sessionId: "sess-2" });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-2"));
		expect(result.current).not.toBe(settled);
		expect(result.current.goBack).toBe(settled.goBack);
	});

	it("swaps straight to a session's cached native view when switching back", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const live = (viewId: string) => ({ viewId, url: "http://localhost:3000/", title: "", canGoBack: false, canGoForward: false, isLoading: false });
		const { result, rerender } = renderHook(
			({ sessionId }) => useBrowserView({ sessionId, active: true, poppedOut: false }),
			{ initialProps: { sessionId: "sess-1" } },
		);
		act(() => result.current.slotRef(slot));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() => bridge.emit(live("42:sess-1")));
		rerender({ sessionId: "sess-2" });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-2"));
		act(() => bridge.emit(live("42:sess-2")));

		// Hold the lookup so only the cached view can be on screen.
		bridge.ensure.mockImplementationOnce(() => new Promise<BrowserNavState>(() => undefined));
		bridge.setBounds.mockClear();
		rerender({ sessionId: "sess-1" });

		// The panel keeps showing the live page, and the first frame's native swap
		// shows the destination before hiding the departing view.
		expect(result.current.viewId).toBe("42:sess-1");
		expect(result.current.navState.url).toBe("http://localhost:3000/");
		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({ viewId: "42:sess-1", visible: true })),
		);
		const calls = bridge.setBounds.mock.calls.map(([input]) => [input.viewId, input.visible]);
		const shown = calls.findIndex(([viewId, visible]) => viewId === "42:sess-1" && visible);
		const hidden = calls.findIndex(([viewId, visible]) => viewId === "42:sess-2" && !visible);
		expect(shown).toBeGreaterThanOrEqual(0);
		expect(hidden).toBeGreaterThan(shown);
		expect(calls.some(([viewId, visible]) => viewId === "42:sess-1" && !visible)).toBe(false);
	});

	it("moves the native page on every frame of the inspector slide", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const gap = document.createElement("div");
		gap.setAttribute("data-slot", "inspector-gap");
		document.body.appendChild(gap);
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		act(() => result.current.slotRef(slot));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() => bridge.emit({ viewId: "42:sess-1", url: "http://localhost:3000/", title: "", canGoBack: false, canGoForward: false, isLoading: false }));
		const slide = (type: string) => {
			const event = new Event(type, { bubbles: true });
			Object.defineProperty(event, "propertyName", { value: "width" });
			gap.dispatchEvent(event);
		};
		await new Promise((resolve) => setTimeout(resolve, 350));
		bridge.setBounds.mockClear();

		act(() => slide("transitionrun"));
		await waitFor(() => expect(bridge.setBounds.mock.calls.length).toBeGreaterThanOrEqual(3));
		act(() => slide("transitionend"));
		const settled = bridge.setBounds.mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(bridge.setBounds.mock.calls.length).toBe(settled);
		expect(bridge.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ viewId: "42:sess-1", visible: true }));
	});

	it("hides the native page while the inspector's clip sweeps, and shows it once the sweep lands", async () => {
		const bridge = setupBridge();
		const rect = (left: number, width: number) => ({ x: left, y: 0, left, top: 0, width, height: 600, right: left + width, bottom: 600, toJSON: () => ({}) }) as DOMRect;
		const split = document.createElement("div");
		const gap = document.createElement("div");
		gap.setAttribute("data-slot", "inspector-gap");
		const panel = document.createElement("div");
		panel.setAttribute("data-panel", "");
		panel.setAttribute("data-slot", "inspector-container");
		split.append(gap, panel);
		document.body.appendChild(split);
		const slot = document.createElement("div");
		panel.appendChild(slot);
		let gapWidth = 100;
		gap.getBoundingClientRect = () => rect(900 - gapWidth, gapWidth);
		panel.getBoundingClientRect = () => rect(500, 400);
		slot.getBoundingClientRect = () => rect(500, 400);
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		act(() => result.current.slotRef(slot));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() => bridge.emit({ viewId: "42:sess-1", url: "http://localhost:3000/", title: "", canGoBack: false, canGoForward: false, isLoading: false }));
		const sweep = (type: string) => {
			const event = new Event(type, { bubbles: true });
			Object.defineProperty(event, "propertyName", { value: "width" });
			gap.dispatchEvent(event);
		};
		await new Promise((resolve) => setTimeout(resolve, 350));
		bridge.setBounds.mockClear();

		act(() => sweep("transitionrun"));
		await waitFor(() => expect(bridge.setBounds.mock.calls.length).toBeGreaterThanOrEqual(2));
		expect(bridge.setBounds.mock.calls.every(([input]) => input.visible === false)).toBe(true);
		gapWidth = 400;
		act(() => sweep("transitionend"));
		expect(bridge.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ viewId: "42:sess-1", visible: true }));
		split.remove();
	});

	it("forgets a sweep whose end never came once its backstop passes, so the next slide still settles", async () => {
		const bridge = setupBridge();
		const rect = (left: number, width: number) => ({ x: left, y: 0, left, top: 0, width, height: 600, right: left + width, bottom: 600, toJSON: () => ({}) }) as DOMRect;
		const split = document.createElement("div");
		const gap = document.createElement("div");
		gap.setAttribute("data-slot", "inspector-gap");
		const panel = document.createElement("div");
		panel.setAttribute("data-panel", "");
		panel.setAttribute("data-slot", "inspector-container");
		split.append(gap, panel);
		document.body.appendChild(split);
		const slot = document.createElement("div");
		panel.appendChild(slot);
		gap.getBoundingClientRect = () => rect(500, 400);
		panel.getBoundingClientRect = () => rect(500, 400);
		let slotLeft = 500;
		slot.getBoundingClientRect = () => rect(slotLeft, 400);
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		act(() => result.current.slotRef(slot));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() => bridge.emit({ viewId: "42:sess-1", url: "http://localhost:3000/", title: "", canGoBack: false, canGoForward: false, isLoading: false }));
		await new Promise((resolve) => setTimeout(resolve, 350));

		// A rail that unmounts mid-sweep never sends its end.
		const now = performance.now();
		const clock = vi.spyOn(performance, "now").mockReturnValue(now);
		act(() => gap.dispatchEvent(new Event(INSPECTOR_SWEEP_START, { bubbles: true })));
		clock.mockReturnValue(now + 1_100);
		await new Promise((resolve) => setTimeout(resolve, 50));

		const slide = (type: string) => {
			const event = new Event(type, { bubbles: true });
			Object.defineProperty(event, "propertyName", { value: "width" });
			gap.dispatchEvent(event);
		};
		act(() => slide("transitionrun"));
		bridge.setBounds.mockClear();
		slotLeft = 520;
		act(() => slide("transitionend"));
		expect(bridge.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ viewId: "42:sess-1", visible: true, rect: expect.objectContaining({ x: 520 }) }));
		clock.mockRestore();
		split.remove();
	});

	it("leaves a hidden page alone while another inspector tab slides", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const gap = document.createElement("div");
		gap.setAttribute("data-slot", "inspector-gap");
		document.body.appendChild(gap);
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: false, poppedOut: false }));
		act(() => result.current.slotRef(slot));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		await new Promise((resolve) => setTimeout(resolve, 350));
		bridge.setBounds.mockClear();

		const event = new Event("transitionrun", { bubbles: true });
		Object.defineProperty(event, "propertyName", { value: "width" });
		act(() => { gap.dispatchEvent(event); });
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(bridge.setBounds).not.toHaveBeenCalled();
	});

	it("shows a cached session's latest page when switching back", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const live = (viewId: string, url: string) => ({ viewId, url, title: "", canGoBack: false, canGoForward: false, isLoading: false });
		const { result, rerender } = renderHook(
			({ sessionId }) => useBrowserView({ sessionId, active: true, poppedOut: false }),
			{ initialProps: { sessionId: "sess-1" } },
		);
		act(() => result.current.slotRef(slot));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() => bridge.emit(live("42:sess-1", "http://localhost:3000/")));
		rerender({ sessionId: "sess-2" });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-2"));

		// An agent navigates sess-1's page while the user is on sess-2.
		act(() => bridge.emit(live("42:sess-1", "http://localhost:3000/next")));
		bridge.ensure.mockImplementationOnce(() => new Promise<BrowserNavState>(() => undefined));
		rerender({ sessionId: "sess-1" });

		expect(result.current.navState.url).toBe("http://localhost:3000/next");
	});

	it("hides the departing view even when ensure answers with a new view first", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const live = (viewId: string) => ({ viewId, url: "http://localhost:3000/", title: "", canGoBack: false, canGoForward: false, isLoading: false });
		const { result, rerender } = renderHook(
			({ sessionId }) => useBrowserView({ sessionId, active: true, poppedOut: false }),
			{ initialProps: { sessionId: "sess-1" } },
		);
		act(() => result.current.slotRef(slot));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() => bridge.emit(live("42:sess-1")));
		rerender({ sessionId: "sess-2" });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-2"));
		act(() => bridge.emit(live("42:sess-2")));

		// sess-1's view was recreated while the user was away.
		bridge.ensure.mockImplementationOnce(async () => live("43:sess-1"));
		bridge.setBounds.mockClear();
		rerender({ sessionId: "sess-1" });

		await waitFor(() => expect(result.current.viewId).toBe("43:sess-1"));
		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({ viewId: "42:sess-2", visible: false })),
		);
	});

	it("leaves the runtime link state to the Browser panel (#6466)", async () => {
		const bridge = setupBridge();
		createSlot();
		renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await act(async () => undefined);

		// SessionView owns this hook; a flapping link must not re-render it.
		expect(bridge.onRuntimeState).not.toHaveBeenCalled();
		expect(bridge.getRuntimeState).not.toHaveBeenCalled();
	});

	it("keeps bounds revisions increasing when the same native view remounts", async () => {
		const bridge = setupBridge();
		const firstSlot = createSlot();
		const first = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(first.result.current.viewId).toBe("42:sess-1"));
		act(() => first.result.current.slotRef(firstSlot));
		await waitFor(() => expect(bridge.setBounds).toHaveBeenCalled());
		first.unmount();
		const firstRevision = Math.max(...bridge.setBounds.mock.calls.map(([input]) => input.revision));

		bridge.setBounds.mockClear();
		const secondSlot = createSlot();
		const second = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(second.result.current.viewId).toBe("42:sess-1"));
		act(() => second.result.current.slotRef(secondSlot));
		await waitFor(() => expect(bridge.setBounds).toHaveBeenCalled());

		expect(bridge.setBounds.mock.calls.every(([input]) => input.revision > firstRevision)).toBe(true);
		second.unmount();
	});

	it("keeps an active blank target live", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() => result.current.slotRef(slot));

		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({
				viewId: "42:sess-1",
				rect: { x: 12, y: 34, width: 320, height: 240 },
				visible: true,
			})),
		);
	});

	it("restores native bounds synchronously when React hands the slot to a new host", async () => {
		const bridge = setupBridge();
		const dockedSlot = createSlot();
		const expandedSlot = createSlot();
		vi.spyOn(expandedSlot, "getBoundingClientRect").mockReturnValue({
			x: 8,
			y: 48,
			top: 48,
			right: 1192,
			bottom: 748,
			left: 8,
			width: 1184,
			height: 700,
			toJSON: () => ({}),
		});
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() => result.current.slotRef(dockedSlot));
		bridge.setBounds.mockClear();

		act(() => {
			result.current.slotRef(null);
			result.current.slotRef(expandedSlot);
		});

		expect(bridge.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
			viewId: "42:sess-1",
			rect: { x: 8, y: 48, width: 1184, height: 700 },
			visible: true,
		}));
	});

	it("tracks popup tabs and routes manual select and close actions", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t2",
				tabs: [
					{
						id: "t1",
						url: "http://localhost:3000/",
						title: "First",
						active: false,
					},
					{
						id: "t2",
						url: "http://localhost:4173/",
						title: "Popup",
						active: true,
					},
				],
				change: { kind: "popup", tabId: "t2" },
			}),
		);

		expect(result.current.activeTabId).toBe("t2");
		expect(result.current.tabNotice).toBe("Opened new tab");

		await act(() => result.current.selectTab("t1"));
		expect(bridge.selectTab).toHaveBeenCalledWith({
			viewId: "42:sess-1",
			tabId: "t1",
		});
		await act(() => result.current.closeTab("t2"));
		expect(bridge.closeTab).toHaveBeenCalledWith({
			viewId: "42:sess-1",
			tabId: "t2",
		});
	});

	it("mutes and unmutes a tab through the bridge", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await act(async () => {
			await result.current.openTab("http://localhost:3000/");
		});

		await act(() => result.current.muteTab("t1", true));
		expect(bridge.muteTab).toHaveBeenCalledWith({
			viewId: "42:sess-1",
			tabId: "t1",
			muted: true,
		});

		await act(() => result.current.muteTab("t1", false));
		expect(bridge.muteTab).toHaveBeenLastCalledWith({
			viewId: "42:sess-1",
			tabId: "t1",
			muted: false,
		});
	});

	it("reuses the active blank tab when opening a chat link", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		await act(() => result.current.openLink("http://localhost:5173/"));

		expect(bridge.navigate).toHaveBeenCalledWith({ viewId: "42:sess-1", url: "http://localhost:5173/" });
		expect(bridge.openTab).not.toHaveBeenCalledWith({ viewId: "42:sess-1", url: "http://localhost:5173/" });
	});

	it("selects an existing matching tab instead of opening a duplicate", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		act(() => bridge.emitTabs({
			viewId: "42:sess-1",
			activeTabId: "t2",
			tabs: [
				{ id: "t1", url: "https://instagram.com/", title: "Instagram", active: false },
				{ id: "t2", url: "https://example.com/", title: "Example", active: true },
			],
			change: { kind: "popup", tabId: "t2" },
		}));
		bridge.getTabs.mockResolvedValue({
			viewId: "42:sess-1",
			activeTabId: "t2",
			tabs: [
				{ id: "t1", url: "https://instagram.com/", title: "Instagram", active: false },
				{ id: "t2", url: "https://example.com/", title: "Example", active: true },
			],
		});

		await act(() => result.current.openLink("https://www.instagram.com/#inbox"));
		expect(bridge.selectTab).toHaveBeenCalledWith({ viewId: "42:sess-1", tabId: "t1" });
		expect(bridge.openTab).not.toHaveBeenCalledWith({
			viewId: "42:sess-1",
			url: "https://www.instagram.com/#inbox",
		});
	});

	it("remembers a closed tab so it can be reopened, and forgets it once reopened", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t2",
				tabs: [
					{
						id: "t1",
						url: "http://localhost:3000/",
						title: "First",
						active: false,
					},
					{
						id: "t2",
						url: "http://localhost:4173/",
						title: "Second",
						active: true,
					},
				],
				change: { kind: "popup", tabId: "t2" },
			}),
		);

		await act(() => result.current.closeTab("t2"));
		expect(result.current.closedTabs).toEqual([
			{
				id: "t2",
				url: "http://localhost:4173/",
				title: "Second",
				favicon: undefined,
			},
		]);

		await act(() => result.current.reopenClosedTab("t2"));
		expect(bridge.openTab).toHaveBeenCalledWith({
			viewId: "42:sess-1",
			url: "http://localhost:4173/",
		});
		expect(result.current.closedTabs).toEqual([]);
	});

	it("remembers a tab closed by a main-process keyboard shortcut", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));

		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t1",
				tabs: [
					{
						id: "t1",
						url: "http://localhost:3000/",
						title: "First",
						active: true,
					},
				],
				change: {
					kind: "closed",
					tabId: "t2",
					tab: {
						id: "t2",
						url: "http://localhost:4173/",
						title: "Keyboard closed",
						active: false,
					},
				},
			}),
		);

		expect(result.current.closedTabs).toEqual([
			{
				id: "t2",
				url: "http://localhost:4173/",
				title: "Keyboard closed",
				favicon: undefined,
			},
		]);
		await act(() => result.current.reopenClosedTab("t2"));
		expect(bridge.openTab).toHaveBeenCalledWith({
			viewId: "42:sess-1",
			url: "http://localhost:4173/",
		});
	});

	it("can reopen a tab immediately after receiving its keyboard-close event", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));

		await act(async () => {
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t1",
				tabs: [
					{
						id: "t1",
						url: "http://localhost:3000/",
						title: "First",
						active: true,
					},
				],
				change: {
					kind: "closed",
					tabId: "t2",
					tab: {
						id: "t2",
						url: "http://localhost:4173/",
						title: "Keyboard closed",
						active: false,
					},
				},
			});
			await result.current.reopenClosedTab("t2");
		});

		expect(bridge.openTab).toHaveBeenCalledWith({
			viewId: "42:sess-1",
			url: "http://localhost:4173/",
		});
	});

	it("reopens a closed tab beyond the former tab cap", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t2",
				tabs: [
					{
						id: "t1",
						url: "http://localhost:3000/",
						title: "First",
						active: false,
					},
					{
						id: "t2",
						url: "http://localhost:4173/",
						title: "Second",
						active: true,
					},
				],
				change: { kind: "popup", tabId: "t2" },
			}),
		);
		await act(() => result.current.closeTab("t2"));
		expect(result.current.closedTabs).toHaveLength(1);

		// Simulate many other tabs having opened since (e.g. via agent activity).
		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t1",
				tabs: Array.from({ length: 16 }, (_, i) => ({
					id: `t${i + 10}`,
					url: `http://localhost:3000/${i}`,
					title: `Tab ${i}`,
					active: i === 0,
				})),
			}),
		);

		await act(() => result.current.reopenClosedTab("t2"));

		expect(bridge.openTab).toHaveBeenCalledWith({
			viewId: "42:sess-1",
			url: "http://localhost:4173/",
		});
		expect(result.current.closedTabs).toHaveLength(0);
	});

	// Regression: the same drop-before-await bug also loses the entry on any
	// other openTab failure (e.g. a race where the cap is hit between the row
	// rendering and the click) — restore it instead.
	it("restores a closed-tab entry if reopening it fails", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t2",
				tabs: [
					{
						id: "t1",
						url: "http://localhost:3000/",
						title: "First",
						active: false,
					},
					{
						id: "t2",
						url: "http://localhost:4173/",
						title: "Second",
						active: true,
					},
				],
				change: { kind: "popup", tabId: "t2" },
			}),
		);
		await act(() => result.current.closeTab("t2"));
		expect(result.current.closedTabs).toHaveLength(1);

		bridge.openTab.mockRejectedValueOnce(new Error("Browser tab creation failed"));
		await act(() => result.current.reopenClosedTab("t2"));

		expect(result.current.closedTabs).toHaveLength(1);
		expect(result.current.tabNotice).toBe("Couldn't reopen that tab");
	});

	// Closing from the tab strip is fire-and-forget, so a rejected close
	// must be handled without becoming an unhandled rejection.
	it("surfaces a notice instead of throwing when closing a tab fails", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));

		bridge.closeTab.mockRejectedValueOnce(new Error("boom"));
		await expect(act(() => result.current.closeTab("t1"))).resolves.toBeUndefined();
		expect(result.current.tabNotice).toBe("Couldn't close that tab");
	});

	it("resyncs a failed tab selection without showing a switch-failure notice", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.activeTabId).toBe("t1"));

		bridge.selectTab.mockRejectedValueOnce(new Error("automation sync failed"));
		bridge.getTabs.mockResolvedValueOnce({
			viewId: "42:sess-1",
			activeTabId: "t2",
			tabs: [{ id: "t2", url: "https://example.test/", title: "Selected", active: true }],
		});
		await expect(act(() => result.current.selectTab("t2"))).resolves.toBeUndefined();
		expect(result.current.activeTabId).toBe("t2");
		expect(result.current.tabNotice).toBe("");

		bridge.selectTab.mockRejectedValueOnce(new Error("tab unavailable"));
		bridge.getTabs.mockRejectedValueOnce(new Error("view unavailable"));
		await expect(act(() => result.current.selectTab("t1"))).resolves.toBeUndefined();
		expect(result.current.tabNotice).toBe("");
	});

	// Regression: the main process can mutate its own tab state (e.g. the
	// automation runtime's closeTarget callback removes the tab) before still
	// reporting the close as failed. Without a resync, the renderer kept
	// showing the already-closed tab's row forever — every retry re-failed
	// identically since the main process had nothing left to close.
	it("resyncs tab state from the main process after a failed close, instead of leaving a ghost row", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t2",
				tabs: [
					{
						id: "t1",
						url: "http://localhost:3000/",
						title: "First",
						active: false,
					},
					{
						id: "t2",
						url: "http://localhost:4173/",
						title: "Second",
						active: true,
					},
				],
				change: { kind: "popup", tabId: "t2" },
			}),
		);

		// The close call rejects, but the main process actually removed t2
		// already — getTabs reflects that reality.
		bridge.closeTab.mockRejectedValueOnce(new Error("agent-browser lost the connection mid-command"));
		bridge.getTabs.mockResolvedValueOnce({
			viewId: "42:sess-1",
			activeTabId: "t1",
			tabs: [
				{
					id: "t1",
					url: "http://localhost:3000/",
					title: "First",
					active: true,
				},
			],
		});

		await act(() => result.current.closeTab("t2"));

		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
	});

	// Regression: closeTab can silently no-op — the underlying native close
	// fails and the tab stays in session.tabs — and the recently-closed
	// capture used to run before ever checking the response, so a tab that
	// visibly failed to close still showed up as "closed" anyway.
	it("does not remember a tab as closed when the main process reports it is still open", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t2",
				tabs: [
					{
						id: "t1",
						url: "http://localhost:3000/",
						title: "First",
						active: false,
					},
					{
						id: "t2",
						url: "http://localhost:4173/",
						title: "Second",
						active: true,
					},
				],
				change: { kind: "popup", tabId: "t2" },
			}),
		);

		bridge.closeTab.mockResolvedValueOnce({
			viewId: "42:sess-1",
			activeTabId: "t2",
			tabs: [
				{
					id: "t1",
					url: "http://localhost:3000/",
					title: "First",
					active: false,
				},
				{
					id: "t2",
					url: "http://localhost:4173/",
					title: "Second",
					active: true,
				},
			],
		});
		await act(() => result.current.closeTab("t2"));

		expect(result.current.closedTabs).toEqual([]);
		expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1", "t2"]);
	});

	it("does not remember a closed blank tab, since there is nothing to reopen", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t2",
				tabs: [
					{ id: "t1", url: "", title: "", active: false },
					{
						id: "t2",
						url: "http://localhost:4173/",
						title: "Second",
						active: true,
					},
				],
				change: { kind: "popup", tabId: "t2" },
			}),
		);

		bridge.closeTab.mockResolvedValueOnce({
			viewId: "42:sess-1",
			activeTabId: "t2",
			tabs: [
				{
					id: "t2",
					url: "http://localhost:4173/",
					title: "Second",
					active: true,
				},
			],
		});
		await act(() => result.current.closeTab("t1"));
		expect(result.current.closedTabs).toEqual([]);
	});

	// Regression: the main process reports a freshly-opened tab as the literal
	// string "about:blank" once its initial load settles (see
	// isBlankBrowserEntry in browser-view-host.ts), not an empty string. A
	// plain truthiness check on the url treated that as "real" content, so
	// closing a tab nobody had navigated in showed up in Recently Closed.
	it("does not remember a closed about:blank tab, since there is nothing to reopen", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t2",
				tabs: [
					{ id: "t1", url: "about:blank", title: "", active: false },
					{
						id: "t2",
						url: "http://localhost:4173/",
						title: "Second",
						active: true,
					},
				],
				change: { kind: "popup", tabId: "t2" },
			}),
		);

		bridge.closeTab.mockResolvedValueOnce({
			viewId: "42:sess-1",
			activeTabId: "t2",
			tabs: [
				{
					id: "t2",
					url: "http://localhost:4173/",
					title: "Second",
					active: true,
				},
			],
		});
		await act(() => result.current.closeTab("t1"));
		expect(result.current.closedTabs).toEqual([]);
	});

	// Regression: unlike live tabs (kept alive in the main process and simply
	// re-fetched), Recently Closed was built up purely from this hook's own
	// state — so switching sessions and back lost the list for good, even
	// though nothing about that session actually changed.
	it("keeps a session's Recently Closed list across switching away and back", async () => {
		const bridge = setupBridge();
		const { result, rerender } = renderHook(
			({ sessionId }) => useBrowserView({ sessionId, active: true, poppedOut: false }),
			{ initialProps: { sessionId: "sess-1" } },
		);
		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t2",
				tabs: [
					{
						id: "t1",
						url: "http://localhost:3000/",
						title: "First",
						active: false,
					},
					{
						id: "t2",
						url: "http://localhost:4173/",
						title: "Second",
						active: true,
					},
				],
				change: { kind: "popup", tabId: "t2" },
			}),
		);
		await act(() => result.current.closeTab("t2"));
		expect(result.current.closedTabs).toEqual([
			{
				id: "t2",
				url: "http://localhost:4173/",
				title: "Second",
				favicon: undefined,
			},
		]);

		rerender({ sessionId: "sess-2" });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-2"));
		expect(result.current.closedTabs).toEqual([]);

		rerender({ sessionId: "sess-1" });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		expect(result.current.closedTabs).toEqual([
			{
				id: "t2",
				url: "http://localhost:4173/",
				title: "Second",
				favicon: undefined,
			},
		]);
	});

	it("forgets a session's Recently Closed list once daemon teardown clears a hidden session target", async () => {
		const bridge = setupBridge();
		const { result, rerender } = renderHook(
			({ sessionEnded }) =>
				useBrowserView({
					sessionId: "sess-1",
					active: false,
					poppedOut: false,
					previewUnavailable: sessionEnded,
					sessionEnded,
				}),
			{ initialProps: { sessionEnded: false } },
		);
		await waitFor(() => expect(result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		act(() =>
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t2",
				tabs: [
					{
						id: "t1",
						url: "http://localhost:3000/",
						title: "First",
						active: false,
					},
					{
						id: "t2",
						url: "http://localhost:4173/",
						title: "Second",
						active: true,
					},
				],
				change: { kind: "popup", tabId: "t2" },
			}),
		);
		await act(() => result.current.closeTab("t2"));
		expect(result.current.closedTabs).toHaveLength(1);

		rerender({ sessionEnded: true });
		await waitFor(() => expect(result.current.closedTabs).toEqual([]));

		const revived = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(revived.result.current.tabs.map((tab) => tab.id)).toEqual(["t1"]));
		expect(revived.result.current.closedTabs).toEqual([]);
	});

	it("remeasures the live native view while moving between panel and maximized browser slots", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const { result, rerender } = renderHook(
			({ poppedOut }) => useBrowserView({ sessionId: "sess-1", active: true, poppedOut }),
			{ initialProps: { poppedOut: false } },
		);
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "http://localhost:3000/",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
		);
		act(() => result.current.slotRef(slot));
		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({
				viewId: "42:sess-1",
				rect: { x: 12, y: 34, width: 320, height: 240 },
				visible: true,
			})),
		);
		bridge.setBounds.mockClear();

		act(() => {
			rerender({ poppedOut: true });
		});

		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({
				viewId: "42:sess-1",
				rect: { x: 12, y: 34, width: 320, height: 240 },
				visible: true,
			})),
		);
	});

	it("clamps the native view to its resizable-panel column when the slot overspills", async () => {
		const bridge = setupBridge();
		// The slot is wider than its column (e.g. the `min-w-[280px]` wrapper on a
		// narrower inspector panel). The native overlay isn't clipped by DOM
		// overflow, so the reported bounds must be intersected with the column.
		const column = document.createElement("div");
		column.setAttribute("data-panel", "");
		column.getBoundingClientRect = vi.fn(() => ({
			x: 100,
			y: 0,
			width: 150,
			height: 600,
			top: 0,
			right: 250,
			bottom: 600,
			left: 100,
			toJSON: () => ({}),
		}));
		const slot = createSlot();
		column.appendChild(slot);
		document.body.appendChild(column);

		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "http://localhost:3000/",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
		);
		act(() => result.current.slotRef(slot));

		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({
				viewId: "42:sess-1",
				// Left edge is inset by the resize handle's reserved 6px (see
				// RESIZE_HANDLE_RESERVE_PX in useBrowserView.ts) so the handle's
				// hit area, inside this same column, is never covered by the view.
				rect: { x: 106, y: 34, width: 144, height: 240 },
				visible: true,
			})),
		);
	});

	it("keeps the inspector viewport width while sliding out of and back into the workspace", async () => {
		const bridge = setupBridge();
		const split = document.createElement("div");
		split.className = "session-split";
		const column = document.createElement("div");
		column.setAttribute("data-panel", "");
		column.dataset.slot = "inspector-container";
		const slot = createSlot();
		const rect = slot.getBoundingClientRect();
		let offset = 0;
		split.getBoundingClientRect = () => ({ ...rect, x: 0, left: 0, right: 800, width: 800 });
		column.getBoundingClientRect = () => ({
			...rect, x: 500 + offset, left: 500 + offset, right: 800 + offset, width: 300,
		});
		slot.getBoundingClientRect = () => ({
			...rect, x: 506 + offset, left: 506 + offset, right: 800 + offset, width: 294,
		});
		column.appendChild(slot);
		split.appendChild(column);
		document.body.appendChild(split);

		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() => result.current.slotRef(slot));

		for (const position of [0, 150, 300, 150, 0]) {
			offset = position;
			act(() => window.dispatchEvent(new Event("resize")));
			await waitFor(() => expect(bridge.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
				rect: { x: 506 + position, y: 34, width: 294, height: 240 },
				visible: true,
			})));
		}
	});

	it("re-measures after a layout transition settles, catching a position-only shift", async () => {
		// A ResizeObserver fires on size changes only; entering pop-out / opening the
		// inspector moves the slot to a new x without resizing it, so the transition
		// itself must drive a settle re-measure or the native overlay keeps stale
		// (spilled) bounds. This is the regression behind the preview covering the
		// terminal until an unrelated window resize fixed it.
		vi.useFakeTimers();
		try {
			const bridge = setupBridge();
			const slot = createSlot();
			const { result, rerender } = renderHook(
				({ poppedOut }) => useBrowserView({ sessionId: "sess-1", active: true, poppedOut }),
				{ initialProps: { poppedOut: false } },
			);
			// ensure() resolves on a microtask; flush it without advancing timers.
			await act(async () => {
				await Promise.resolve();
			});
			// Simulate a real nav state with URL so the positioning effect shows the view.
			act(() =>
				bridge.emit({
					viewId: "42:sess-1",
					url: "http://localhost:3000/",
					title: "",
					canGoBack: false,
					canGoForward: false,
					isLoading: false,
				}),
			);
			act(() => result.current.slotRef(slot));
			// Flush the mount measure (immediate frame + settle timer).
			await act(async () => {
				vi.advanceTimersByTime(300);
			});
			expect(bridge.setBounds).toHaveBeenCalled();

			// Pop-out transition: the immediate frame captures the still-animating
			// geometry; the final position only lands once the panel has settled.
			act(() => rerender({ poppedOut: true }));
			await act(async () => {
				vi.advanceTimersByTime(20);
			});
			bridge.setBounds.mockClear();
			slot.getBoundingClientRect = vi.fn(() => ({
				x: 240,
				y: 34,
				width: 320,
				height: 240,
				top: 34,
				right: 560,
				bottom: 274,
				left: 240,
				toJSON: () => ({}),
			}));
			await act(async () => {
				vi.advanceTimersByTime(300);
			});
			expect(bridge.setBounds).toHaveBeenCalledWith(
				expect.objectContaining({
					rect: expect.objectContaining({ x: 240, width: 320 }),
				}),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("hides the native view when inactive and on unmount without destroying session state", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const { result, rerender, unmount } = renderHook(
			({ active }) => useBrowserView({ sessionId: "sess-1", active, poppedOut: false }),
			{ initialProps: { active: true } },
		);
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		act(() => result.current.slotRef(slot));

		rerender({ active: false });
		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
				viewId: "42:sess-1",
				rect: { x: 0, y: 0, width: 0, height: 0 },
				visible: false,
			})),
		);

		unmount();
		expect(bridge.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
			viewId: "42:sess-1",
			rect: { x: 0, y: 0, width: 0, height: 0 },
			visible: false,
		}));
		expect(bridge.destroy).not.toHaveBeenCalled();
	});

	it("destroys a transient Settings Browser view on close so another login starts fresh", async () => {
		const bridge = setupBridge();
		const first = renderHook(() => useBrowserView({
			sessionId: "settings-login-browser:1", active: true, poppedOut: true, transient: true,
		}));
		await waitFor(() => expect(first.result.current.viewId).toBe("42:settings-login-browser:1"));
		first.unmount();
		expect(bridge.destroy).toHaveBeenCalledExactlyOnceWith("42:settings-login-browser:1");

		const second = renderHook(() => useBrowserView({
			sessionId: "settings-login-browser:2", active: true, poppedOut: true, transient: true,
		}));
		await waitFor(() => expect(second.result.current.viewId).toBe("42:settings-login-browser:2"));
		expect(bridge.ensure).toHaveBeenLastCalledWith("settings-login-browser:2", false);
		second.unmount();
		expect(bridge.destroy).toHaveBeenCalledWith("42:settings-login-browser:2");
	});

	it("destroys a transient view if native creation finishes after Settings closes", async () => {
		const bridge = setupBridge();
		let finish!: (state: BrowserNavState) => void;
		bridge.ensure.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
		const view = renderHook(() => useBrowserView({
			sessionId: "settings-login-browser:3", active: true, poppedOut: true, transient: true,
		}));
		view.unmount();
		await act(async () => finish(bridge.stateFor("42:settings-login-browser:3")));
		expect(bridge.destroy).toHaveBeenCalledExactlyOnceWith("42:settings-login-browser:3");
	});

	it("does not navigate a transient login link after Settings closes during creation", async () => {
		const bridge = setupBridge();
		const pending: Array<(state: BrowserNavState) => void> = [];
		bridge.ensure.mockImplementation(() => new Promise((resolve) => { pending.push(resolve); }));
		const view = renderHook(() => useBrowserView({
			sessionId: "settings-login-browser:4", active: true, poppedOut: true, transient: true,
		}));
		const opening = view.result.current.openLink("https://app.cline.bot/auth/device");
		expect(pending).toHaveLength(2);
		view.unmount();
		await act(async () => {
			pending.forEach((finish) => finish(bridge.stateFor("42:settings-login-browser:4")));
			await opening;
		});
		expect(bridge.destroy).toHaveBeenCalledWith("42:settings-login-browser:4");
		expect(bridge.getTabs).not.toHaveBeenCalled();
		expect(bridge.navigate).not.toHaveBeenCalled();
		expect(bridge.openTab).not.toHaveBeenCalled();
	});

	it("does not snapshot or park the native page for an ordinary modal dialog", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "http://localhost:3000/",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
		);
		act(() => result.current.slotRef(slot));
		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({
				viewId: "42:sess-1",
				rect: { x: 12, y: 34, width: 320, height: 240 },
				visible: true,
			})),
		);

		// Attaching the slot also schedules a measure for the next frame; let it
		// land first, or a slow run sees it after the clear below.
		await act(async () => {
			await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
		});
		bridge.setBounds.mockClear();
		const dialog = document.createElement("div");
		dialog.setAttribute("role", "dialog");
		dialog.setAttribute("data-state", "open");
		await act(async () => {
			document.body.appendChild(dialog);
			await Promise.resolve();
		});
		// The slot's 280ms settle re-measure may resend the same visible bounds
		// on a slow runner; what must not happen is parking the page (hidden bounds).
		expect(bridge.setBounds).not.toHaveBeenCalledWith(expect.objectContaining({ visible: false }));

		bridge.setBounds.mockClear();
		await act(async () => {
			dialog.remove();
			await Promise.resolve();
		});
	});

	it("raises the shell above the live native view while a browser overlay is open", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "http://localhost:3000/",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
		);
		act(() => result.current.slotRef(slot));
		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({
				viewId: "42:sess-1",
				rect: { x: 12, y: 34, width: 320, height: 240 },
				visible: true,
			})),
		);

		const menu = document.createElement("div");
		menu.setAttribute("role", "menu");
		menu.setAttribute("data-browser-native-overlay", "true");
		menu.setAttribute("data-state", "open");
		await act(async () => {
			document.body.appendChild(menu);
			await Promise.resolve();
		});

		await waitFor(() => expect(bridge.setOverlayOpen).toHaveBeenCalledWith(true));
	});

	it("opens a browser overlay without waiting for a snapshot", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "http://localhost:3000/",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
		);
		act(() => result.current.slotRef(slot));
		await waitFor(() => expect(result.current.navState.url).toBe("http://localhost:3000/"));

		const menu = document.createElement("div");
		menu.setAttribute("role", "menu");
		menu.setAttribute("data-browser-native-overlay", "true");
		menu.setAttribute("data-state", "open");
		await act(async () => {
			document.body.appendChild(menu);
			await Promise.resolve();
		});
		await waitFor(() => expect(bridge.setOverlayOpen).toHaveBeenCalledWith(true));
	});

	it("keeps the native page live while native composition raises a browser overlay", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "http://localhost:3000/",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
		);
		act(() => result.current.slotRef(slot));
		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({
				viewId: "42:sess-1",
				rect: { x: 12, y: 34, width: 320, height: 240 },
				visible: true,
			})),
		);

		const menu = document.createElement("div");
		menu.setAttribute("role", "menu");
		menu.setAttribute("data-browser-native-overlay", "true");
		menu.setAttribute("data-state", "open");
		await act(async () => {
			document.body.appendChild(menu);
			await Promise.resolve();
		});

		await waitFor(() => expect(bridge.setOverlayOpen).toHaveBeenCalledWith(true));

		menu.remove();
		await waitFor(() => expect(bridge.setOverlayOpen).toHaveBeenLastCalledWith(false));
	});

	it("tracks a reused portal when its data-state flips in place", async () => {
		// Radix reuses its portal node and flips data-state="open"↔"closed" without
		// adding/removing a body child. A childList-only observer misses this, so the
		// view stays un-parked while the dropdown is open. The hardened observer must
		// catch the in-place attribute flip and re-park.
		const bridge = setupBridge();
		const slot = createSlot();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));

		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "http://localhost:3000/",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
		);
		act(() => result.current.slotRef(slot));

		// The portal node is present the whole time; only its data-state flips.
		const portal = document.createElement("div");
		portal.setAttribute("role", "menu");
		portal.setAttribute("data-browser-native-overlay", "true");
		portal.setAttribute("data-state", "closed");
		await act(async () => {
			document.body.appendChild(portal);
			await Promise.resolve();
		});

		await act(async () => {
			portal.setAttribute("data-state", "open");
			await Promise.resolve();
		});
		await waitFor(() => expect(bridge.setOverlayOpen).toHaveBeenCalledWith(true));

		await act(async () => {
			portal.setAttribute("data-state", "closed");
			await Promise.resolve();
		});
		await waitFor(() => expect(bridge.setOverlayOpen).toHaveBeenLastCalledWith(false));
	});

	it("does not raise the browser overlay during sidebar resize", async () => {
		const bridge = setupBridge();
		renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		bridge.setOverlayOpen.mockClear();

		await act(async () => {
			document.body.classList.add("is-resizing-x");
			await Promise.resolve();
		});
		expect(bridge.setOverlayOpen).not.toHaveBeenCalled();

		await act(async () => {
			document.body.classList.remove("is-resizing-x");
			await Promise.resolve();
		});
		expect(bridge.setOverlayOpen).not.toHaveBeenCalled();
	});

	it("does not scan the document for unrelated data-state mutations", async () => {
		const bridge = setupBridge();
		renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		const querySelector = vi.spyOn(document, "querySelector");

		const unrelated = document.createElement("button");
		unrelated.setAttribute("data-state", "closed");
		document.body.appendChild(unrelated);
		await act(async () => {
			unrelated.setAttribute("data-state", "open");
			await Promise.resolve();
		});

		expect(querySelector).not.toHaveBeenCalledWith(OPEN_BROWSER_OVERLAY_SELECTOR);
		expect(bridge.setOverlayOpen).not.toHaveBeenCalled();
	});

	it("updates nav state only for the current view", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		act(() =>
			bridge.emit({
				viewId: "other:sess-1",
				url: "https://ignored.test/",
				title: "Ignored",
				canGoBack: true,
				canGoForward: true,
				isLoading: true,
			}),
		);
		expect(result.current.navState.url).toBe("");

		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "http://localhost:5173/",
				title: "Local app",
				canGoBack: false,
				canGoForward: true,
				isLoading: false,
			}),
		);
		expect(result.current.navState.url).toBe("http://localhost:5173/");
		expect(result.current.navState.title).toBe("Local app");
	});

	it("never exposes a departed session's leftover navState, even transiently, once sessionId changes", async () => {
		// `navState` is component state, not derived from `sessionId` — without a
		// synchronous ownership guard, the hook returns the PREVIOUS session's
		// stale url for one render before its own reset effect lands. A
		// consumer that decides whether to auto-open a browser tab from
		// `navState.url` (e.g. SessionView) could read that stale render and
		// wrongly treat a departed session's leftover URL as this session's own
		// content. An effect that observes every committed render, not just the
		// final settled one, is the only way to catch a transient wrong value —
		// checking `result.current` after `rerender` proves nothing here, since
		// testing-library's `act` flushes any reset effect before returning.
		const bridge = setupBridge();
		const observedUrls: string[] = [];
		function useProbe(sid: string) {
			const view = useBrowserView({
				sessionId: sid,
				active: true,
				poppedOut: false,
			});
			useEffect(() => {
				observedUrls.push(view.navState.url);
			});
			return view;
		}
		const { rerender } = renderHook(({ sessionId }) => useProbe(sessionId), {
			initialProps: { sessionId: "sess-1" },
		});
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "http://localhost:3000/",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
		);

		observedUrls.length = 0;
		rerender({ sessionId: "sess-2" });
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-2", false));

		expect(observedUrls).not.toContain("http://localhost:3000/");
	});

	it("navigates on each preview revision, including a same-URL re-run, and ignores replays", async () => {
		const bridge = setupBridge();
		const { rerender } = renderHook(
			({ previewUrl, previewRevision }) =>
				useBrowserView({
					sessionId: "sess-1",
					active: true,
					poppedOut: false,
					previewUrl,
					previewRevision,
				}),
			{
				initialProps: {
					previewUrl: "http://localhost:5173/",
					previewRevision: 1,
				},
			},
		);

		await waitFor(() =>
			expect(bridge.navigate).toHaveBeenCalledWith({
				viewId: "42:sess-1",
				url: "http://localhost:5173/",
				preview: true,
			}),
		);
		expect(bridge.navigate).toHaveBeenCalledTimes(1);

		// CDC replays the session payload on an unrelated update (revision
		// unchanged) — the panel must not reload.
		rerender({ previewUrl: "http://localhost:5173/", previewRevision: 1 });
		expect(bridge.navigate).toHaveBeenCalledTimes(1);

		// Re-running `ao preview` with the SAME url bumps the revision and must
		// re-navigate (refresh) — the regression this issue fixes.
		rerender({ previewUrl: "http://localhost:5173/", previewRevision: 2 });
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(2));

		// A changed target with a fresh revision navigates to the new URL.
		rerender({
			previewUrl: "file:///tmp/preview/index.html",
			previewRevision: 3,
		});
		await waitFor(() =>
			expect(bridge.navigate).toHaveBeenCalledWith({
				viewId: "42:sess-1",
				url: "file:///tmp/preview/index.html",
				preview: true,
			}),
		);
		expect(bridge.navigate).toHaveBeenCalledTimes(3);
	});

	it("never opens a disconnected remote localhost preview on this machine", async () => {
		const browser = setupBridge();
		const resolve = vi.spyOn(aoBridge.remotes, "previewUrl").mockRejectedValueOnce(new Error("disconnected"))
			.mockResolvedValue("http://ao-preview-abc.localhost:4000/");
		vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const { rerender } = renderHook(({ proxyBase }) => useBrowserView({
			sessionId: "remote:box-a:ao-1",
			origin: { hostId: "box-a", sessionId: "ao-1", proxyBase },
			active: true,
			poppedOut: false,
			previewUrl: "http://localhost:5173/",
			previewRevision: 1,
		}), { initialProps: { proxyBase: "" } });
		await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
		expect(browser.navigate).not.toHaveBeenCalled();
		rerender({ proxyBase: "http://127.0.0.1:4000/token" });
		await waitFor(() => expect(browser.navigate).toHaveBeenCalledWith({
			viewId: "42:remote:box-a:ao-1", url: "http://ao-preview-abc.localhost:4000/", preview: true,
		}));
		expect(browser.navigate).not.toHaveBeenCalledWith(expect.objectContaining({ url: "http://localhost:5173/" }));
	});

	it("revokes a remote preview origin when its target clears or session terminates", async () => {
		const browser = setupBridge();
		const resolve = vi.spyOn(aoBridge.remotes, "previewUrl").mockImplementation(async (_hostId, _sessionId, source) =>
			source ? "http://ao-preview-abc.localhost:4000/" : "");
		const { rerender } = renderHook(({ previewUrl, previewRevision, previewUnavailable }) => useBrowserView({
			sessionId: "remote:box-a:ao-1",
			origin: { hostId: "box-a", sessionId: "ao-1", proxyBase: "http://127.0.0.1:4000/token" },
			active: true, poppedOut: false, previewUrl, previewRevision, previewUnavailable, sessionEnded: previewUnavailable,
		}), { initialProps: { previewUrl: "http://localhost:5173/", previewRevision: 1, previewUnavailable: false } });
		await waitFor(() => expect(resolve).toHaveBeenCalledWith("box-a", "ao-1", "http://localhost:5173/"));
		rerender({ previewUrl: "", previewRevision: 2, previewUnavailable: false });
		await waitFor(() => expect(resolve).toHaveBeenLastCalledWith("box-a", "ao-1", ""));
		rerender({ previewUrl: "http://localhost:5173/", previewRevision: 3, previewUnavailable: false });
		await waitFor(() => expect(resolve).toHaveBeenLastCalledWith("box-a", "ao-1", "http://localhost:5173/"));
		rerender({ previewUrl: "http://localhost:5173/", previewRevision: 3, previewUnavailable: true });
		await waitFor(() => expect(resolve).toHaveBeenLastCalledWith("box-a", "ao-1", ""));
		expect(browser.navigate).not.toHaveBeenCalledWith(expect.objectContaining({ url: "http://localhost:5173/" }));
	});

	describe("agent browser tab", () => {
		const viewId = "42:remote:box-a:ao-1";
		const agentUrl = "https://ao-preview-11112222333344445555666677778888.localhost:47663/v/cdp?embed=1&sq=70&ss=1";
		const appPreview = "https://ao-preview-0123456789abcdef0123456789abcdef.localhost:47663/";
		const remote = { sessionId: "remote:box-a:ao-1", origin: { hostId: "box-a", sessionId: "ao-1", proxyBase: "http://127.0.0.1:4000/token" }, active: true, poppedOut: false };

		it("asks main to show a remote session's agent browser", async () => {
			const browser = setupBridge();
			vi.spyOn(aoBridge.remotes, "agentBrowserUrl").mockResolvedValue(agentUrl);
			renderHook(() => useBrowserView(remote));
			await waitFor(() => expect(browser.openTab).toHaveBeenCalledWith({ viewId, url: agentUrl }));
			expect(browser.navigate).not.toHaveBeenCalled();
		});

		it("asks main to show a cloud session's agent browser, backing off until it is up", async () => {
			vi.useFakeTimers();
			try {
				const browser = setupBridge();
				const remoteLookup = vi.spyOn(aoBridge.remotes, "agentBrowserUrl");
				const lookup = vi.spyOn(aoBridge.cloudCp, "agentBrowserUrl").mockResolvedValueOnce("").mockResolvedValue(agentUrl);
				renderHook(() => useBrowserView({ sessionId: "ses-1", cloudAgentBrowser: { baseUrl: "https://cp.example", orgId: "org-1", sessionId: "ses-1" }, active: true, poppedOut: false }));
				await act(() => vi.advanceTimersByTimeAsync(0));
				expect(lookup).toHaveBeenCalledWith("https://cp.example", "org-1", "ses-1");
				await act(() => vi.advanceTimersByTimeAsync(2_000));
				expect(lookup).toHaveBeenCalledTimes(2);
				expect(browser.openTab).toHaveBeenCalledWith({ viewId: "42:ses-1", url: agentUrl });
				expect(remoteLookup).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});

		describe("an address typed in a Cloud session", () => {
			const cloud = { sessionId: "ses-1", cloudAgentBrowser: { baseUrl: "https://cp.example", orgId: "org-1", sessionId: "ses-1" }, active: true, poppedOut: false };
			const cloudViewId = "42:ses-1";

			it("loads the sandbox's localhost in the agent's browser tab, not this computer's", async () => {
				const browser = setupBridge();
				vi.spyOn(aoBridge.cloudCp, "agentBrowserUrl").mockResolvedValue("");
				const ownTab = { id: "t1", url: "https://example.com/", title: "Example", active: true };
				const agentTab = { id: "a1", url: "https://news.example/", title: "News", active: false, remote: { tabId: "R1" } };
				browser.getTabs.mockResolvedValue({ viewId: cloudViewId, activeTabId: "t1", tabs: [ownTab, agentTab] });
				const { result } = renderHook(() => useBrowserView(cloud));
				await waitFor(() => expect(result.current.viewId).toBe(cloudViewId));
				await act(() => result.current.navigateFromAddress!("localhost:3001"));
				expect(browser.selectTab).toHaveBeenCalledWith({ viewId: cloudViewId, tabId: "a1" });
				expect(browser.navigate).toHaveBeenLastCalledWith({ viewId: cloudViewId, url: "localhost:3001" });
			});

			it("opens it here and says so while the sandbox's browser is not up", async () => {
				const browser = setupBridge();
				vi.spyOn(aoBridge.cloudCp, "agentBrowserUrl").mockResolvedValue("");
				browser.getTabs.mockResolvedValue({ viewId: cloudViewId, activeTabId: "t1", tabs: [{ id: "t1", url: "", title: "", active: true }] });
				const { result } = renderHook(() => useBrowserView(cloud));
				await waitFor(() => expect(result.current.viewId).toBe(cloudViewId));
				await act(() => result.current.navigateFromAddress!("http://localhost:3001/"));
				expect(browser.selectTab).not.toHaveBeenCalled();
				expect(browser.navigate).toHaveBeenLastCalledWith({ viewId: cloudViewId, url: "http://localhost:3001/" });
				expect(result.current.tabNotice).toBe("Opened on this computer");
			});

			it("leaves other addresses, and a local session's localhost, in the tab the person is on", async () => {
				const browser = setupBridge();
				vi.spyOn(aoBridge.cloudCp, "agentBrowserUrl").mockResolvedValue("");
				const { result } = renderHook(() => useBrowserView(cloud));
				await waitFor(() => expect(result.current.viewId).toBe(cloudViewId));
				await act(() => result.current.navigateFromAddress!("https://example.com/"));
				expect(browser.navigate).toHaveBeenLastCalledWith({ viewId: cloudViewId, url: "https://example.com/" });
				const local = renderHook(() => useBrowserView({ sessionId: "ses-2", active: true, poppedOut: false }));
				await waitFor(() => expect(local.result.current.viewId).toBe("42:ses-2"));
				await act(() => local.result.current.navigateFromAddress!("localhost:3001"));
				expect(browser.selectTab).not.toHaveBeenCalled();
				expect(browser.navigate).toHaveBeenLastCalledWith({ viewId: "42:ses-2", url: "localhost:3001" });
			});
		});

		it("opens a preview beside the agent tab, never over it", async () => {
			const browser = setupBridge();
			vi.spyOn(aoBridge.remotes, "agentBrowserUrl").mockResolvedValue("");
			vi.spyOn(aoBridge.remotes, "previewUrl").mockResolvedValue(appPreview);
			// Before its viewer reports, an agent tab is still empty.
			const agentTab = { id: "t1", url: "", title: "", active: true, remote: { tabId: "" } };
			browser.getTabs.mockResolvedValue({ viewId, activeTabId: "t1", tabs: [agentTab] });
			renderHook(() => useBrowserView({ ...remote, previewUrl: "http://localhost:5173/", previewRevision: 1 }));
			await waitFor(() => expect(browser.openTab).toHaveBeenCalledWith({ viewId, url: appPreview, preview: true }));
			expect(browser.navigate).not.toHaveBeenCalled();
		});

		it("updates the preview tab rather than the agent tab the person is on", async () => {
			const browser = setupBridge();
			vi.spyOn(aoBridge.remotes, "agentBrowserUrl").mockResolvedValue("");
			vi.spyOn(aoBridge.remotes, "previewUrl").mockResolvedValue(appPreview);
			const agentTab = { id: "a1", url: "https://en.wikipedia.org/wiki/Starfish", title: "Starfish", active: true, remote: { tabId: "R1" } };
			const previewTab = { id: "t1", url: "http://localhost:5174/", title: "Daybook", active: false, preview: true };
			browser.getTabs.mockResolvedValue({ viewId, activeTabId: "a1", tabs: [previewTab, agentTab] });
			renderHook(() => useBrowserView({ ...remote, previewUrl: "http://localhost:5173/", previewRevision: 1 }));
			await waitFor(() => expect(browser.navigate).toHaveBeenCalledWith({ viewId, url: appPreview, preview: true }));
			expect(browser.selectTab).toHaveBeenCalledWith({ viewId, tabId: "t1" });
			expect(browser.openTab).not.toHaveBeenCalled();
		});

		it("leaves the panel alone when the host has no agent browser", async () => {
			const browser = setupBridge();
			const lookup = vi.spyOn(aoBridge.remotes, "agentBrowserUrl").mockResolvedValue("");
			renderHook(() => useBrowserView(remote));
			await waitFor(() => expect(lookup).toHaveBeenCalledWith("box-a", "ao-1"));
			expect(browser.navigate).not.toHaveBeenCalled();
			expect(browser.openTab).not.toHaveBeenCalled();
		});

		it("asks again, backing off, for an agent browser that is not up yet", async () => {
			vi.useFakeTimers();
			try {
				const browser = setupBridge();
				// Redeploying, then up.
				const lookup = vi.spyOn(aoBridge.remotes, "agentBrowserUrl").mockResolvedValueOnce("").mockResolvedValueOnce("").mockResolvedValue(agentUrl);
				renderHook(() => useBrowserView(remote));
				await act(() => vi.advanceTimersByTimeAsync(0));
				expect(lookup).toHaveBeenCalledTimes(1);
				await act(() => vi.advanceTimersByTimeAsync(2_000));
				expect(lookup).toHaveBeenCalledTimes(2);
				await act(() => vi.advanceTimersByTimeAsync(3_999));
				expect(lookup).toHaveBeenCalledTimes(2);
				await act(() => vi.advanceTimersByTimeAsync(1));
				expect(lookup).toHaveBeenCalledTimes(3);
				expect(browser.openTab).toHaveBeenCalledWith({ viewId, url: agentUrl });
			} finally {
				vi.useRealTimers();
			}
		});

		it("keeps asking for the agent browser while the view stays, every 15 s at most, and stops as soon as it goes", async () => {
			vi.useFakeTimers();
			try {
				setupBridge();
				const lookup = vi.spyOn(aoBridge.remotes, "agentBrowserUrl").mockResolvedValue("");
				const view = renderHook(() => useBrowserView(remote));
				await act(() => vi.advanceTimersByTimeAsync(0));
				await act(() => vi.advanceTimersByTimeAsync(10 * 60_000));
				// At 0, 2, 6 and 14 s, then every 15 s: an agent may first use its
				// browser long after the view opened.
				expect(lookup).toHaveBeenCalledTimes(43);
				view.unmount();
				lookup.mockClear();
				await act(() => vi.advanceTimersByTimeAsync(60 * 60_000));
				expect(lookup).not.toHaveBeenCalled();
			} finally {
				vi.useRealTimers();
			}
		});

		it("asks again after a failed lookup", async () => {
			vi.useFakeTimers();
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			try {
				const browser = setupBridge();
				const lookup = vi.spyOn(aoBridge.remotes, "agentBrowserUrl").mockRejectedValueOnce(new Error("proxy failed")).mockResolvedValue(agentUrl);
				renderHook(() => useBrowserView(remote));
				await act(() => vi.advanceTimersByTimeAsync(0));
				expect(lookup).toHaveBeenCalledTimes(1);
				await act(() => vi.advanceTimersByTimeAsync(2_000));
				expect(lookup).toHaveBeenCalledTimes(2);
				expect(browser.openTab).toHaveBeenCalledWith(expect.objectContaining({ url: agentUrl }));
			} finally {
				vi.useRealTimers();
			}
		});

		it("opens a link in the person's own tab, never in an agent tab", async () => {
			const browser = setupBridge();
			vi.spyOn(aoBridge.remotes, "agentBrowserUrl").mockResolvedValue("");
			// An agent tab on about:blank reports no URL, and another is already on the link.
			const blankAgent = { id: "a1", url: "", title: "", active: true, remote: { tabId: "R1" } };
			const sameAgent = { id: "a2", url: "https://example.com/", title: "Example", active: false, remote: { tabId: "R2" } };
			browser.getTabs.mockResolvedValue({ viewId, activeTabId: "a1", tabs: [blankAgent, sameAgent] });
			const { result } = renderHook(() => useBrowserView(remote));
			await waitFor(() => expect(browser.getTabs).toHaveBeenCalled());
			await act(() => result.current.openLink("https://example.com/"));
			expect(browser.openTab).toHaveBeenCalledWith({ viewId, url: "https://example.com/" });
			expect(browser.navigate).not.toHaveBeenCalled();
			expect(browser.selectTab).not.toHaveBeenCalled();
		});

		it("keeps a closed agent tab out of Recently Closed", async () => {
			const browser = setupBridge();
			vi.spyOn(aoBridge.remotes, "agentBrowserUrl").mockResolvedValue("");
			const { result } = renderHook(() => useBrowserView(remote));
			await waitFor(() => expect(result.current.tabs.length).toBeGreaterThan(0));
			act(() => browser.emitTabs({
				viewId,
				activeTabId: "a1",
				tabs: [
					{ id: "t1", url: "https://example.org/", title: "Mine", active: false },
					{ id: "a1", url: "http://localhost:5173/", title: "Agent's app", active: true, remote: { tabId: "R1" } },
				],
				change: { kind: "popup", tabId: "a1" },
			}));
			browser.closeTab.mockResolvedValue({ viewId, activeTabId: "t1", tabs: [{ id: "t1", url: "https://example.org/", title: "Mine", active: true }] });
			await act(() => result.current.closeTab("a1"));
			expect(result.current.closedTabs).toEqual([]);
		});
	});

	it("keeps the user's manual navigation on session switch-back and only re-navigates on a new preview", async () => {
		// Regression for #3536: the native view survives a session switch in the
		// main process with the user's last URL (e.g. google.com), but the preview
		// effect used to re-fire on remount and navigate it back to previewUrl.
		const bridge = setupBridge();
		const { result, rerender } = renderHook(
			({ sessionId, previewUrl, previewRevision }) =>
				useBrowserView({
					sessionId,
					active: true,
					poppedOut: false,
					previewUrl,
					previewRevision,
				}),
			{
				initialProps: {
					sessionId: "sess-1",
					previewUrl: "http://localhost:5217/" as string | undefined,
					previewRevision: 1 as number | undefined,
				},
			},
		);
		await waitFor(() =>
			expect(bridge.navigate).toHaveBeenCalledWith({
				viewId: "42:sess-1",
				url: "http://localhost:5217/",
				preview: true,
			}),
		);
		expect(bridge.navigate).toHaveBeenCalledTimes(1);

		// The user browses elsewhere; the main-process view now holds google.com.
		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "https://www.google.com/",
				title: "Google",
				canGoBack: true,
				canGoForward: false,
				isLoading: false,
			}),
		);

		// Switch to another session, then back.
		rerender({
			sessionId: "sess-2",
			previewUrl: undefined,
			previewRevision: undefined,
		});
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-2"));
		rerender({
			sessionId: "sess-1",
			previewUrl: "http://localhost:5217/",
			previewRevision: 1,
		});
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		// The already-consumed preview must not be re-asserted: the view keeps
		// whatever the user navigated to.
		expect(bridge.navigate).toHaveBeenCalledTimes(1);
		expect(bridge.clear).not.toHaveBeenCalled();

		// A genuine new `ao preview` (revision bump) still takes over.
		rerender({
			sessionId: "sess-1",
			previewUrl: "http://localhost:5217/",
			previewRevision: 2,
		});
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(2));
		expect(bridge.navigate).toHaveBeenLastCalledWith({
			viewId: "42:sess-1",
			url: "http://localhost:5217/",
			preview: true,
		});
	});

	it("does not re-navigate to the preview when the hook fully remounts for the same session", async () => {
		// SessionView may unmount entirely on a session switch; the consumed
		// trigger must outlive the hook instance, not just a prop change.
		const bridge = setupBridge();
		const first = renderHook(() =>
			useBrowserView({
				sessionId: "sess-1",
				active: true,
				poppedOut: false,
				previewUrl: "http://localhost:5217/",
				previewRevision: 1,
			}),
		);
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(1));
		first.unmount();

		const second = renderHook(() =>
			useBrowserView({
				sessionId: "sess-1",
				active: true,
				poppedOut: false,
				previewUrl: "http://localhost:5217/",
				previewRevision: 1,
			}),
		);
		await waitFor(() => expect(second.result.current.viewId).toBe("42:sess-1"));
		expect(bridge.navigate).toHaveBeenCalledTimes(1);
		second.unmount();
	});

	it("re-applies the preview after termination frees the consumed trigger for a reused session ID", async () => {
		const bridge = setupBridge();
		const first = renderHook(
			({ sessionEnded }) =>
				useBrowserView({
					sessionId: "sess-1",
					active: false,
					poppedOut: false,
					previewUnavailable: sessionEnded,
					sessionEnded,
					previewUrl: "http://localhost:5217/",
					previewRevision: 1,
				}),
			{ initialProps: { sessionEnded: false } },
		);
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(1));
		first.rerender({ sessionEnded: true });
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledTimes(2));
		first.unmount();

		// A fresh worker reusing the session ID gets its own preview navigation.
		const second = renderHook(() =>
			useBrowserView({
				sessionId: "sess-1",
				active: true,
				poppedOut: false,
				previewUrl: "http://localhost:5217/",
				previewRevision: 1,
			}),
		);
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(2));
		second.unmount();
	});

	it("re-applies the preview on remount without a native browser, whose view state does not survive", async () => {
		// In web/mock mode navState is component-local, so remounting with an
		// already-consumed trigger must still restore the static preview.
		const original = window.ao;
		window.ao = undefined;
		try {
			const props = {
				sessionId: "sess-1",
				active: true,
				poppedOut: false,
				previewUrl: "http://localhost:5217/",
				previewRevision: 1,
			};
			const first = renderHook(() => useBrowserView(props));
			await waitFor(() => expect(first.result.current.navState.url).toBe("http://localhost:5217/"));
			first.unmount();

			const second = renderHook(() => useBrowserView(props));
			await waitFor(() => expect(second.result.current.navState.url).toBe("http://localhost:5217/"));
			second.unmount();
		} finally {
			window.ao = original;
		}
	});

	it("navigates each worker to its own target when sessions share a revision number", async () => {
		const bridge = setupBridge();
		const { rerender } = renderHook(
			({ sessionId, previewUrl }) =>
				useBrowserView({
					sessionId,
					active: true,
					poppedOut: false,
					previewUrl,
					previewRevision: 1,
				}),
			{
				initialProps: {
					sessionId: "sess-1",
					previewUrl: "http://127.0.0.1:4173/",
				},
			},
		);

		await waitFor(() =>
			expect(bridge.navigate).toHaveBeenCalledWith({
				viewId: "42:sess-1",
				url: "http://127.0.0.1:4173/",
				preview: true,
			}),
		);

		rerender({ sessionId: "sess-2", previewUrl: "http://127.0.0.1:5173/" });
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-2", false));
		await waitFor(() =>
			expect(bridge.navigate).toHaveBeenCalledWith({
				viewId: "42:sess-2",
				url: "http://127.0.0.1:5173/",
				preview: true,
			}),
		);
		expect(bridge.navigate).toHaveBeenCalledTimes(2);
	});

	it("navigates legacy preview URLs when the daemon omits preview revisions", async () => {
		const bridge = setupBridge();
		const { result, rerender } = renderHook(
			({ previewUrl }) =>
				useBrowserView({
					sessionId: "sess-1",
					active: true,
					poppedOut: false,
					previewUrl,
				}),
			{ initialProps: { previewUrl: undefined as string | undefined } },
		);
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		expect(bridge.navigate).not.toHaveBeenCalled();

		rerender({ previewUrl: "http://localhost:5173/" });
		await waitFor(() =>
			expect(bridge.navigate).toHaveBeenCalledWith({
				viewId: "42:sess-1",
				url: "http://localhost:5173/",
				preview: true,
			}),
		);
		expect(bridge.navigate).toHaveBeenCalledTimes(1);

		rerender({ previewUrl: "http://localhost:5173/" });
		expect(bridge.navigate).toHaveBeenCalledTimes(1);

		rerender({
			previewUrl: "C:\\Users\\Lenovo\\Downloads\\sm5\\paper_explainer.html",
		});
		await waitFor(() =>
			expect(bridge.navigate).toHaveBeenCalledWith({
				viewId: "42:sess-1",
				url: "C:\\Users\\Lenovo\\Downloads\\sm5\\paper_explainer.html",
				preview: true,
			}),
		);
		expect(bridge.navigate).toHaveBeenCalledTimes(2);
	});

	it("clears the view when the preview is reset (ao preview clear) and does not navigate", async () => {
		const bridge = setupBridge();
		const { rerender } = renderHook(
			({ previewUrl, previewRevision }) =>
				useBrowserView({
					sessionId: "sess-1",
					active: true,
					poppedOut: false,
					previewUrl,
					previewRevision,
				}),
			{
				initialProps: {
					previewUrl: "http://localhost:5173/" as string | undefined,
					previewRevision: 1,
				},
			},
		);
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(1));

		// `ao preview clear` empties previewUrl and bumps the revision.
		rerender({ previewUrl: undefined, previewRevision: 2 });
		await waitFor(() => expect(bridge.clear).toHaveBeenCalledWith("42:sess-1"));
		expect(bridge.navigate).toHaveBeenCalledTimes(1);
	});

	it("does not navigate or clear without a preview URL at revision zero", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		expect(bridge.navigate).not.toHaveBeenCalled();
		expect(bridge.clear).not.toHaveBeenCalled();
	});

	it("reopens an available artifact after daemon termination destroys its native target", async () => {
		const bridge = setupBridge();
		const { rerender } = renderHook(
			({ sessionEnded }) => useBrowserView({
				sessionId: "sess-1", active: true, poppedOut: false, previewUnavailable: false, sessionEnded,
				previewUrl: "http://ao-preview-artifact.onwxg.localhost:3300/report.html", previewRevision: 1,
			}),
			{ initialProps: { sessionEnded: false } },
		);
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(1));
		rerender({ sessionEnded: true });
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(2));
		expect(bridge.ensure).toHaveBeenCalledTimes(2);
		expect(bridge.destroy).not.toHaveBeenCalled();
	});

	it("preserves manual navigation when revisiting an already-ended artifact session", async () => {
		const bridge = setupBridge();
		const options = {
			sessionId: "sess-1", active: true, poppedOut: false, previewUnavailable: false, sessionEnded: true,
			previewUrl: "http://ao-preview-artifact.onwxg.localhost:3300/report.html", previewRevision: 1,
		};
		const first = renderHook(() => useBrowserView(options));
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(1));
		await act(() => first.result.current.navigate("https://example.com/manual"));
		first.unmount();
		const second = renderHook(() => useBrowserView(options));
		await waitFor(() => expect(second.result.current.viewId).toBe("42:sess-1"));
		expect(bridge.navigate).toHaveBeenCalledTimes(2);
	});

	it("keeps manual browsing available for an already terminated session while suppressing stale previews", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({
			sessionId: "sess-1",
			active: true,
			poppedOut: false,
			previewUnavailable: true,
			sessionEnded: true,
			previewUrl: "http://localhost:5173/",
			previewRevision: 1,
		}));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));
		expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false);
		expect(bridge.navigate).not.toHaveBeenCalled();

		await act(() => result.current.navigate("https://example.com/"));
		expect(bridge.navigate).toHaveBeenCalledWith({ viewId: "42:sess-1", url: "https://example.com/" });
	});

	it("preserves an actively viewed page when the session ends without destroying or clobbering it", async () => {
		const bridge = setupBridge();
		const liveUrl = "https://github.com/OrchestratorInc/agent-orchestrator/pull/11369";
		bridge.ensure.mockImplementation(async (sessionId: string) => ({
			viewId: `42:${sessionId}`,
			url: liveUrl,
			title: "PR #11369",
			canGoBack: true,
			canGoForward: false,
			isLoading: false,
		}));
		bridge.navigate.mockImplementation(async ({ viewId, url }: { viewId: string; url: string }) => ({
			...bridge.stateFor(viewId),
			url,
			title: "PR #11369",
		}));
		const { rerender, result } = renderHook(
			({ sessionEnded }) =>
				useBrowserView({
					sessionId: "sess-1",
					active: true,
					poppedOut: false,
					previewUnavailable: sessionEnded,
					sessionEnded,
					previewUrl: liveUrl,
					previewRevision: 1,
				}),
			{ initialProps: { sessionEnded: false } },
		);
		await waitFor(() => expect(result.current.navState.url).toBe(liveUrl));
		expect(bridge.navigate).toHaveBeenCalledTimes(1);

		rerender({ sessionEnded: true });
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledTimes(2));
		expect(bridge.destroy).not.toHaveBeenCalled();
		expect(bridge.clear).not.toHaveBeenCalled();
		expect(bridge.navigate).toHaveBeenCalledTimes(1);
		expect(result.current.viewId).toBe("42:sess-1");
		expect(result.current.navState.url).toBe(liveUrl);

		rerender({ sessionEnded: false });
		await waitFor(() => expect(result.current.navState.url).toBe(liveUrl));
		expect(bridge.navigate).toHaveBeenCalledTimes(1);
	});

	it("resyncs a hidden target cleared by daemon teardown without auto-loading stale previews, and resumes previews on restore", async () => {
		const bridge = setupBridge();
		const { rerender, result } = renderHook(
			({ sessionEnded }) =>
				useBrowserView({
					sessionId: "sess-1",
					active: false,
					poppedOut: false,
					previewUnavailable: sessionEnded,
					sessionEnded,
					previewUrl: "http://localhost:5173/",
					previewRevision: 1,
				}),
			{ initialProps: { sessionEnded: false } },
		);
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(1));

		rerender({ sessionEnded: true });
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledTimes(2));
		expect(bridge.destroy).not.toHaveBeenCalled();
		expect(bridge.clear).not.toHaveBeenCalled();
		expect(bridge.navigate).toHaveBeenCalledTimes(1);
		expect(result.current.viewId).toBe("42:sess-1");

		rerender({ sessionEnded: false });
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(2));
	});

	it("stops polling remote agent browsers and detaches existing remote agent tabs once a session ends", async () => {
		const bridge = setupBridge();
		const agentBrowserUrl = vi.spyOn(aoBridge.remotes, "agentBrowserUrl").mockResolvedValue("");
		renderHook(() => useBrowserView({
			sessionId: "remote:box-a:ao-1",
			origin: { hostId: "box-a", sessionId: "ao-1", proxyBase: "http://127.0.0.1:4000/token" },
			active: true,
			poppedOut: false,
			previewUnavailable: true,
			sessionEnded: true,
		}));
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("remote:box-a:ao-1", false));
		await waitFor(() => expect(bridge.detachAgentTabs).toHaveBeenCalledWith("42:remote:box-a:ao-1"));
		expect(agentBrowserUrl).not.toHaveBeenCalled();
	});

	it("destroys and recreates a remote Temporary browser on session end while preserving a named remote profile", async () => {
		const tempBridge = setupBridge();
		let tempInstance = 1;
		tempBridge.ensure.mockImplementation(async (sessionId: string) => ({
			viewId: `42:${sessionId}`,
			instanceId: tempInstance,
			url: tempInstance === 1 ? "https://signed-in.example.com/" : "",
			title: "",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		}));
		tempBridge.destroy.mockImplementation(() => {
			tempInstance += 1;
		});
		const tempOrigin = { hostId: "box-a", sessionId: "ao-temp", proxyBase: "http://127.0.0.1:4000/token" };
		const tempHook = renderHook(
			({ sessionEnded }) =>
				useBrowserView({
					sessionId: "remote:box-a:ao-temp",
					origin: tempOrigin,
					active: true,
					poppedOut: false,
					previewUnavailable: sessionEnded,
					sessionEnded,
				}),
			{ initialProps: { sessionEnded: false } },
		);
		await waitFor(() => expect(tempHook.result.current.navState.url).toBe("https://signed-in.example.com/"));
		act(() => {
			tempBridge.emitTabs({
				viewId: "42:remote:box-a:ao-temp",
				activeTabId: "t1",
				tabs: [{ id: "t1", url: "https://signed-in.example.com/", title: "Signed in", active: true }],
				change: {
					kind: "closed",
					tabId: "t2",
					tab: { id: "t2", url: "https://other.example.com/", title: "Other", active: false },
				},
			});
		});
		expect(tempHook.result.current.closedTabs).toHaveLength(1);

		tempHook.rerender({ sessionEnded: true });
		await waitFor(() => expect(tempBridge.destroy).toHaveBeenCalledWith("42:remote:box-a:ao-temp"));
		await waitFor(() => expect(tempHook.result.current.navState.url).toBe(""));
		expect(tempHook.result.current.closedTabs).toEqual([]);
		tempHook.unmount();

		const namedBridge = setupBridge();
		namedBridge.getProfile.mockImplementation(async (viewId: string) => ({
			viewId,
			profileId: "profile-work",
			temporary: false,
		}));
		namedBridge.ensure.mockImplementation(async (sessionId: string) => ({
			viewId: `42:${sessionId}`,
			instanceId: 10,
			url: "https://docs.example.com/",
			title: "Docs",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		}));
		const namedOrigin = { hostId: "box-a", sessionId: "ao-named", proxyBase: "http://127.0.0.1:4000/token" };
		const namedHook = renderHook(
			({ sessionEnded }) =>
				useBrowserView({
					sessionId: "remote:box-a:ao-named",
					origin: namedOrigin,
					active: true,
					poppedOut: false,
					previewUnavailable: sessionEnded,
					sessionEnded,
				}),
			{ initialProps: { sessionEnded: false } },
		);
		await waitFor(() => expect(namedHook.result.current.navState.url).toBe("https://docs.example.com/"));

		namedHook.rerender({ sessionEnded: true });
		await waitFor(() => expect(namedBridge.detachAgentTabs).toHaveBeenCalledWith("42:remote:box-a:ao-named"));
		expect(namedBridge.destroy).not.toHaveBeenCalled();
		expect(namedHook.result.current.navState.url).toBe("https://docs.example.com/");
		namedHook.unmount();
	});

	it("clears a Cloud Temporary browser even when Cloud readiness is false at session end", async () => {
		const bridge = setupBridge();
		let instanceId = 1;
		bridge.ensure.mockImplementation(async (sessionId: string) => ({
			viewId: `42:${sessionId}`,
			instanceId,
			url: instanceId === 1 ? "https://cloud-signed-in.example.com/" : "",
			title: "",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		}));
		bridge.destroy.mockImplementation(() => {
			instanceId += 1;
		});

		const cloudAgent = { baseUrl: "https://cp.example", orgId: "org-1", sessionId: "cloud-1" };
		const { rerender, result, unmount } = renderHook(
			({ cloudAgentBrowser, sessionEnded }) =>
				useBrowserView({
					sessionId: "cloud-1",
					cloudAgentBrowser,
					isCloudSession: true,
					active: true,
					poppedOut: false,
					previewUnavailable: sessionEnded,
					sessionEnded,
				}),
			{ initialProps: { cloudAgentBrowser: cloudAgent as typeof cloudAgent | undefined, sessionEnded: false } },
		);
		await waitFor(() => expect(result.current.navState.url).toBe("https://cloud-signed-in.example.com/"));
		act(() => {
			bridge.emitTabs({
				viewId: "42:cloud-1",
				activeTabId: "t1",
				tabs: [{ id: "t1", url: "https://cloud-signed-in.example.com/", title: "Signed in", active: true }],
				change: {
					kind: "closed",
					tabId: "t2",
					tab: { id: "t2", url: "https://closed.example.com/", title: "Closed", active: false },
				},
			});
		});
		expect(result.current.closedTabs).toHaveLength(1);

		rerender({ cloudAgentBrowser: undefined, sessionEnded: false });
		rerender({ cloudAgentBrowser: undefined, sessionEnded: true });
		await waitFor(() => expect(bridge.destroy).toHaveBeenCalledWith("42:cloud-1"));
		await waitFor(() => expect(result.current.navState.url).toBe(""));
		expect(result.current.closedTabs).toEqual([]);
		unmount();
	});

	it("retries pending remote Temporary cleanup on return after switching away mid-lookup, while preserving post-cleanup browsing", async () => {
		const bridge = setupBridge();
		let tempInstance = 1;
		let resolvePendingProfile: ((value: import("../../shared/browser-profiles").BrowserProfileViewState) => void) | undefined;
		let deferProfileLookup = false;
		const urlsBySession = new Map<string, string>([
			["remote:box-a:ao-temp", "https://signed-in.example.com/"],
			["sess-other", "https://other.example.com/"],
		]);
		bridge.ensure.mockImplementation(async (sessionId: string) => ({
			viewId: `42:${sessionId}`,
			instanceId: sessionId === "remote:box-a:ao-temp" ? tempInstance : 99,
			url: urlsBySession.get(sessionId) ?? "",
			title: "",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		}));
		bridge.destroy.mockImplementation((viewId: string) => {
			if (viewId === "42:remote:box-a:ao-temp") {
				tempInstance += 1;
				urlsBySession.set("remote:box-a:ao-temp", "");
			}
		});
		bridge.navigate.mockImplementation(async ({ viewId, url }) => {
			const sid = viewId.replace(/^42:/, "");
			urlsBySession.set(sid, url);
			return { ...bridge.stateFor(viewId), url };
		});
		bridge.getProfile.mockImplementation((viewId: string) => {
			if (viewId === "42:remote:box-a:ao-temp" && deferProfileLookup) {
				deferProfileLookup = false;
				return new Promise((resolve) => {
					resolvePendingProfile = resolve;
				});
			}
			return Promise.resolve({ viewId, profileId: null, temporary: true });
		});

		const tempOrigin = { hostId: "box-a", sessionId: "ao-temp", proxyBase: "http://127.0.0.1:4000/token" };
		const { rerender, result } = renderHook(
			({ sessionId, origin, sessionEnded }) =>
				useBrowserView({
					sessionId,
					origin,
					active: true,
					poppedOut: false,
					previewUnavailable: sessionEnded,
					sessionEnded,
				}),
			{
				initialProps: {
					sessionId: "remote:box-a:ao-temp",
					origin: tempOrigin as typeof tempOrigin | undefined,
					sessionEnded: false,
				},
			},
		);
		await waitFor(() => expect(result.current.navState.url).toBe("https://signed-in.example.com/"));

		deferProfileLookup = true;
		rerender({ sessionId: "remote:box-a:ao-temp", origin: tempOrigin, sessionEnded: true });
		await waitFor(() => expect(resolvePendingProfile).toBeDefined());

		rerender({ sessionId: "sess-other", origin: undefined, sessionEnded: false });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-other"));
		resolvePendingProfile?.({ viewId: "42:remote:box-a:ao-temp", profileId: null, temporary: true });
		await Promise.resolve();
		expect(bridge.destroy).not.toHaveBeenCalled();

		rerender({ sessionId: "remote:box-a:ao-temp", origin: tempOrigin, sessionEnded: true });
		await waitFor(() => expect(bridge.destroy).toHaveBeenCalledWith("42:remote:box-a:ao-temp"));
		await waitFor(() => expect(result.current.navState.url).toBe(""));

		await act(async () => {
			await result.current.navigate("https://after-cleanup.example.com/");
		});
		bridge.destroy.mockClear();

		rerender({ sessionId: "sess-other", origin: undefined, sessionEnded: false });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-other"));

		rerender({ sessionId: "remote:box-a:ao-temp", origin: tempOrigin, sessionEnded: true });
		await waitFor(() => expect(result.current.navState.url).toBe("https://after-cleanup.example.com/"));
		expect(bridge.destroy).not.toHaveBeenCalled();
	});

	it("preserves manual navigation after a local artifact when the native target survives termination, and replays only when recreated", async () => {
		const bridge = setupBridge();
		const artifactUrl = "http://127.0.0.1:3001/api/v1/sessions/sess-1/artifacts/report.html";
		const manualUrl = "https://example.com/";
		let currentUrl = "";
		let instanceId = 1;
		bridge.ensure.mockImplementation(async (sessionId: string) => ({
			viewId: `42:${sessionId}`,
			instanceId,
			url: currentUrl,
			title: "",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		}));
		bridge.navigate.mockImplementation(async ({ viewId, url }) => {
			currentUrl = url;
			return { ...bridge.stateFor(viewId), url };
		});

		const { rerender, result } = renderHook(
			({ sessionEnded }) =>
				useBrowserView({
					sessionId: "sess-1",
					active: true,
					poppedOut: false,
					previewUnavailable: false,
					sessionEnded,
					previewUrl: artifactUrl,
					previewRevision: 1,
				}),
			{ initialProps: { sessionEnded: false } },
		);
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledWith({ viewId: "42:sess-1", url: artifactUrl, preview: true }));

		await act(async () => {
			await result.current.navigate(manualUrl);
		});
		bridge.navigate.mockClear();

		rerender({ sessionEnded: true });
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledTimes(2));
		expect(bridge.setAnnotationMode).toHaveBeenCalledWith({ viewId: "42:sess-1", enabled: false });
		expect(bridge.navigate).not.toHaveBeenCalled();

		rerender({ sessionEnded: false });
		await waitFor(() => expect(result.current.navState.url).toBe(manualUrl));
		expect(bridge.navigate).not.toHaveBeenCalled();

		instanceId = 2;
		currentUrl = "";
		rerender({ sessionEnded: true });
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledWith({ viewId: "42:sess-1", url: artifactUrl, preview: true }));
	});

	it("preserves manual navigation when switching back to an ended artifact session restored while viewing another session", async () => {
		const bridge = setupBridge();
		const artifactUrl = "http://127.0.0.1:3001/api/v1/sessions/sess-a/artifacts/report.html";
		const manualUrl = "https://example.com/";
		const urlsBySession = new Map<string, string>();
		bridge.ensure.mockImplementation(async (sessionId: string) => ({
			viewId: `42:${sessionId}`,
			instanceId: sessionId === "sess-a" ? 1 : 2,
			url: urlsBySession.get(sessionId) ?? "",
			title: "",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		}));
		bridge.navigate.mockImplementation(async ({ viewId, url }) => {
			const sessionId = viewId.replace(/^42:/, "");
			urlsBySession.set(sessionId, url);
			return { ...bridge.stateFor(viewId), url };
		});

		const { rerender, result } = renderHook(
			({ sessionId, sessionEnded, previewUrl }) =>
				useBrowserView({
					sessionId,
					active: true,
					poppedOut: false,
					previewUnavailable: false,
					sessionEnded,
					previewUrl,
					previewRevision: previewUrl ? 1 : undefined,
				}),
			{ initialProps: { sessionId: "sess-a", sessionEnded: false, previewUrl: artifactUrl as string | undefined } },
		);
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledWith({ viewId: "42:sess-a", url: artifactUrl, preview: true }));

		await act(async () => {
			await result.current.navigate(manualUrl);
		});
		bridge.navigate.mockClear();

		rerender({ sessionId: "sess-a", sessionEnded: true, previewUrl: artifactUrl });
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledTimes(2));
		expect(bridge.navigate).not.toHaveBeenCalled();

		rerender({ sessionId: "sess-b", sessionEnded: false, previewUrl: undefined });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-b"));

		rerender({ sessionId: "sess-a", sessionEnded: false, previewUrl: artifactUrl });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-a"));
		await waitFor(() => expect(result.current.navState.url).toBe(manualUrl));
		expect(bridge.navigate).not.toHaveBeenCalled();

		rerender({ sessionId: "sess-b", sessionEnded: false, previewUrl: undefined });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-b"));

		urlsBySession.set("sess-a", "");
		bridge.ensure.mockImplementation(async (sessionId: string) => ({
			viewId: `42:${sessionId}`,
			instanceId: sessionId === "sess-a" ? 3 : 2,
			url: urlsBySession.get(sessionId) ?? "",
			title: "",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		}));
		rerender({ sessionId: "sess-a", sessionEnded: false, previewUrl: artifactUrl });
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledWith({ viewId: "42:sess-a", url: artifactUrl, preview: true }));
	});

	it("preserves recently closed tabs when a retained browser's active tab is blank on session end", async () => {
		const bridge = setupBridge();
		bridge.ensure.mockImplementation(async (sessionId: string) => ({
			viewId: `42:${sessionId}`,
			instanceId: 7,
			url: "",
			title: "",
			canGoBack: false,
			canGoForward: false,
			isLoading: false,
		}));

		const { rerender, result } = renderHook(
			({ sessionEnded }) =>
				useBrowserView({
					sessionId: "sess-1",
					active: true,
					poppedOut: false,
					previewUnavailable: sessionEnded,
					sessionEnded,
				}),
			{ initialProps: { sessionEnded: false } },
		);
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		act(() => {
			bridge.emitTabs({
				viewId: "42:sess-1",
				activeTabId: "t1",
				tabs: [{ id: "t1", url: "", title: "", active: true }],
				change: {
					kind: "closed",
					tabId: "t2",
					tab: { id: "t2", url: "https://example.com/", title: "Example", active: false },
				},
			});
		});
		expect(result.current.closedTabs).toHaveLength(1);

		rerender({ sessionEnded: true });
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledTimes(2));
		expect(result.current.closedTabs).toHaveLength(1);
		expect(result.current.closedTabs[0]?.url).toBe("https://example.com/");
	});

	it("ignores stale navigateFromAddress continuations when switching sessions while getTabs is in flight", async () => {
		const bridge = setupBridge();
		let resolveTabs: ((value: BrowserTabsState) => void) | undefined;
		bridge.getTabs.mockImplementation((viewId: string) => {
			if (viewId === "42:sess-a") {
				return new Promise<BrowserTabsState>((resolve) => {
					resolveTabs = resolve;
				});
			}
			return Promise.resolve({
				viewId,
				activeTabId: "t1",
				tabs: [{ id: "t1", url: "https://b.example.com/", title: "B", active: true }],
			});
		});

		const { rerender, result } = renderHook(
			({ sessionId, sessionEnded }) =>
				useBrowserView({
					sessionId,
					active: true,
					poppedOut: false,
					previewUnavailable: sessionEnded,
					sessionEnded,
				}),
			{ initialProps: { sessionId: "sess-a", sessionEnded: true } },
		);
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-a"));

		const pendingNav = result.current.navigateFromAddress?.("https://a-only.example.com/");
		rerender({ sessionId: "sess-b", sessionEnded: false });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-b"));

		resolveTabs?.({
			viewId: "42:sess-a",
			activeTabId: "t1",
			tabs: [{ id: "t1", url: "", title: "", active: true }],
		});
		await pendingNav;
		expect(bridge.navigate).not.toHaveBeenCalled();
		expect(bridge.openTab).not.toHaveBeenCalled();
	});

	it("hides the native view while an element outside the slot is fullscreen, and restores it on exit", async () => {
		// The terminal pane's fullscreen button promotes it into the DOM top layer,
		// which covers every DOM node but not the native view — Chromium composites
		// that above the page regardless. The transition also leaves the slot's box
		// untouched, so no observer fires and the view kept painting its stale
		// bounds over the fullscreen terminal, toolbar-less. Fullscreen must hide it.
		vi.useFakeTimers();
		try {
			const bridge = setupBridge();
			const slot = createSlot();
			const terminalPane = document.createElement("div");
			document.body.appendChild(terminalPane);

			const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
			await act(async () => {
				await Promise.resolve();
			});
			act(() =>
				bridge.emit({
					viewId: "42:sess-1",
					url: "http://localhost:3000/",
					title: "",
					canGoBack: false,
					canGoForward: false,
					isLoading: false,
				}),
			);
			act(() => result.current.slotRef(slot));
			await act(async () => {
				vi.advanceTimersByTime(300);
			});
			expect(bridge.setBounds).toHaveBeenLastCalledWith(
				expect.objectContaining({
					visible: true,
					rect: expect.objectContaining({ width: 320 }),
				}),
			);

			// Terminal pane enters fullscreen: the slot is not inside it, so the
			// view must go hidden even though the slot's own box never changed.
			bridge.setBounds.mockClear();
			setFullscreenElement(terminalPane);
			act(() => document.dispatchEvent(new Event("fullscreenchange")));
			await act(async () => {
				vi.advanceTimersByTime(300);
			});
			expect(bridge.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({
				viewId: "42:sess-1",
				rect: { x: 0, y: 0, width: 0, height: 0 },
				visible: false,
			}));

			// Exiting fullscreen restores the view at its measured bounds.
			bridge.setBounds.mockClear();
			setFullscreenElement(null);
			act(() => document.dispatchEvent(new Event("fullscreenchange")));
			await act(async () => {
				vi.advanceTimersByTime(300);
			});
			expect(bridge.setBounds).toHaveBeenLastCalledWith(
				expect.objectContaining({
					visible: true,
					rect: expect.objectContaining({ x: 12, width: 320 }),
				}),
			);
		} finally {
			vi.useRealTimers();
		}
	});

	it("keeps the native view visible when the slot itself is inside the fullscreen element", async () => {
		// Guards the `contains` check: if the browser subtree is the thing going
		// fullscreen, the slot is still on screen and must keep painting.
		const bridge = setupBridge();
		const host = document.createElement("div");
		document.body.appendChild(host);
		const slot = createSlot();
		host.appendChild(slot);

		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalledWith("sess-1", false));
		act(() =>
			bridge.emit({
				viewId: "42:sess-1",
				url: "http://localhost:3000/",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			}),
		);
		act(() => result.current.slotRef(slot));

		setFullscreenElement(host);
		act(() => document.dispatchEvent(new Event("fullscreenchange")));

		await waitFor(() =>
			expect(bridge.setBounds).toHaveBeenLastCalledWith(
				expect.objectContaining({
					visible: true,
					rect: expect.objectContaining({ width: 320 }),
				}),
			),
		);
	});
});

describe("useBrowserView scroll geometry", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		document.body.replaceChildren();
		resetConsumedPreviewTriggersForTest();
		resetClosedTabsForTest();
		resetNativeViewCacheForTest();
	});

	async function shownSlot() {
		const bridge = setupBridge();
		const column = document.createElement("div");
		const chat = document.createElement("div");
		document.body.append(column, chat);
		const slot = createSlot();
		column.appendChild(slot);
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalled());
		act(() => bridge.emit({ viewId: "42:sess-1", url: "http://localhost:3000/", title: "", canGoBack: false, canGoForward: false, isLoading: false }));
		act(() => result.current.slotRef(slot));
		await waitFor(() => expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({ visible: true })));
		// Let the ref-handoff and settle measures finish.
		await new Promise((resolve) => setTimeout(resolve, 350));
		bridge.setBounds.mockClear();
		const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 40));
		return { bridge, column, chat, slot, nextFrame };
	}

	it("ignores scrolling beside the browser, such as the chat", async () => {
		const { bridge, chat, nextFrame } = await shownSlot();
		for (let i = 0; i < 5; i++) {
			act(() => { chat.dispatchEvent(new Event("scroll")); });
			await nextFrame();
		}
		expect(bridge.setBounds).not.toHaveBeenCalled();
	});

	it("sends nothing when a scroll around the browser leaves it where it was", async () => {
		const { bridge, column, nextFrame } = await shownSlot();
		act(() => { column.dispatchEvent(new Event("scroll")); });
		await nextFrame();
		expect(bridge.setBounds).not.toHaveBeenCalled();
	});

	it("follows a scroll that moves the browser", async () => {
		const { bridge, column, slot, nextFrame } = await shownSlot();
		vi.mocked(slot.getBoundingClientRect).mockReturnValue({
			x: 12, y: 4, width: 320, height: 240, top: 4, right: 332, bottom: 244, left: 12, toJSON: () => ({}),
		} as DOMRect);
		act(() => { column.dispatchEvent(new Event("scroll")); });
		await nextFrame();
		expect(bridge.setBounds).toHaveBeenCalledTimes(1);
		expect(bridge.setBounds).toHaveBeenLastCalledWith(expect.objectContaining({ rect: expect.objectContaining({ y: 4 }), visible: true }));
	});

	it("still re-sends unchanged geometry for non-scroll layout changes", async () => {
		const { bridge, nextFrame } = await shownSlot();
		act(() => { window.dispatchEvent(new Event("resize")); });
		await nextFrame();
		expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({ visible: true }));
	});
});

describe("useBrowserView scroll geometry while hidden", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		document.body.replaceChildren();
		resetConsumedPreviewTriggersForTest();
		resetClosedTabsForTest();
		resetNativeViewCacheForTest();
	});

	const nextFrame = () => new Promise((resolve) => setTimeout(resolve, 40));

	it("does not re-send hidden bounds for every scroll while the panel is closed", async () => {
		const bridge = setupBridge();
		const chat = document.createElement("div");
		document.body.append(chat);
		renderHook(() => useBrowserView({ sessionId: "sess-1", active: false, poppedOut: false }));
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalled());
		act(() => bridge.emit({ viewId: "42:sess-1", url: "http://localhost:3000/", title: "", canGoBack: false, canGoForward: false, isLoading: false }));
		await new Promise((resolve) => setTimeout(resolve, 350));
		// The view is hidden by now; scrolling must not keep saying so.
		bridge.setBounds.mockClear();
		for (let i = 0; i < 5; i++) {
			act(() => { chat.dispatchEvent(new Event("scroll")); });
			act(() => { document.dispatchEvent(new Event("scroll")); });
			await nextFrame();
		}
		expect(bridge.setBounds.mock.calls.filter(([input]) => input.visible === true)).toEqual([]);
		expect(bridge.setBounds.mock.calls.length).toBeLessThanOrEqual(1);
	});

	it("still sends a hide that comes from something other than scrolling", async () => {
		const bridge = setupBridge();
		const slot = createSlot();
		const { result, rerender } = renderHook(({ active }) => useBrowserView({ sessionId: "sess-1", active, poppedOut: false }), { initialProps: { active: true } });
		await waitFor(() => expect(bridge.ensure).toHaveBeenCalled());
		act(() => bridge.emit({ viewId: "42:sess-1", url: "http://localhost:3000/", title: "", canGoBack: false, canGoForward: false, isLoading: false }));
		act(() => result.current.slotRef(slot));
		await new Promise((resolve) => setTimeout(resolve, 350));
		rerender({ active: false });
		await nextFrame();
		bridge.setBounds.mockClear();
		// Hiding again (another deactivation path) is never deduplicated.
		rerender({ active: true });
		rerender({ active: false });
		await nextFrame();
		expect(bridge.setBounds).toHaveBeenCalledWith(expect.objectContaining({ viewId: "42:sess-1", visible: false }));
	});

	it("cancels optimistic openLink state and prevents navigation when stop is called while awaiting getTabs", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		let resolveTabs!: (value: BrowserTabsState) => void;
		bridge.getTabs.mockImplementationOnce(
			() =>
				new Promise<BrowserTabsState>((resolve) => {
					resolveTabs = resolve;
				}),
		);

		let opening!: Promise<void>;
		act(() => {
			opening = result.current.openLink("https://slow.example.test/docs");
		});
		expect(result.current.navState.isLoading).toBe(true);
		expect(result.current.navState.pendingUrl).toBe("https://slow.example.test/docs");

		await act(async () => {
			await result.current.stop();
		});
		expect(result.current.navState.isLoading).toBe(false);
		expect(result.current.navState.pendingUrl).toBeUndefined();

		await act(async () => {
			resolveTabs({
				viewId: "42:sess-1",
				activeTabId: "t1",
				tabs: [{ id: "t1", url: "", title: "", active: true }],
			});
			await opening;
		});
		expect(bridge.navigate).not.toHaveBeenCalled();
		expect(bridge.openTab).not.toHaveBeenCalled();
		expect(bridge.selectTab).not.toHaveBeenCalled();
	});

	it("opens both destinations when two openLink calls overlap while awaiting getTabs", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		const populatedTabs: BrowserTabsState = {
			viewId: "42:sess-1",
			activeTabId: "t1",
			tabs: [{ id: "t1", url: "https://existing.example.test/", title: "Existing", active: true }],
		};
		let resolveFirst!: (value: BrowserTabsState) => void;
		let resolveSecond!: (value: BrowserTabsState) => void;
		bridge.getTabs
			.mockImplementationOnce(() => new Promise<BrowserTabsState>((resolve) => { resolveFirst = resolve; }))
			.mockImplementationOnce(() => new Promise<BrowserTabsState>((resolve) => { resolveSecond = resolve; }));

		let first!: Promise<void>;
		let second!: Promise<void>;
		act(() => {
			first = result.current.openLink("https://first.example.test/");
			second = result.current.openLink("https://second.example.test/");
		});

		await act(async () => {
			resolveFirst(populatedTabs);
			resolveSecond(populatedTabs);
			await Promise.all([first, second]);
		});

		expect(bridge.openTab).toHaveBeenCalledWith({ viewId: "42:sess-1", url: "https://first.example.test/" });
		expect(bridge.openTab).toHaveBeenCalledWith({ viewId: "42:sess-1", url: "https://second.example.test/" });
	});

	it("does not adopt a departed session view when sessionId changes while openLink awaits ensure", async () => {
		const bridge = setupBridge();
		const pendingSess1: Array<(state: BrowserNavState) => void> = [];
		bridge.ensure.mockImplementation((sessionId: string) => {
			if (sessionId === "sess-1") {
				return new Promise<BrowserNavState>((resolve) => { pendingSess1.push(resolve); });
			}
			return Promise.resolve(bridge.stateFor(`42:${sessionId}`));
		});

		const { result, rerender } = renderHook(
			({ sessionId }) => useBrowserView({ sessionId, active: true, poppedOut: false }),
			{ initialProps: { sessionId: "sess-1" } },
		);

		let opening!: Promise<void>;
		act(() => {
			opening = result.current.openLink("https://departed.example.test/");
		});
		expect(pendingSess1).toHaveLength(2);

		rerender({ sessionId: "sess-2" });
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-2"));

		await act(async () => {
			const departedState: BrowserNavState = {
				...bridge.stateFor("42:sess-1"),
				url: "https://old-session.example.test/",
				title: "Old session",
			};
			pendingSess1.forEach((resolve) => resolve(departedState));
			await opening;
		});

		expect(result.current.viewId).toBe("42:sess-2");
		expect(result.current.navState.viewId).toBe("42:sess-2");
		expect(result.current.navState.url).toBe("");
		expect(bridge.getTabs).not.toHaveBeenCalledWith("42:sess-1");
		expect(bridge.navigate).not.toHaveBeenCalled();
		expect(bridge.openTab).not.toHaveBeenCalled();
	});

	it("cancels a deferred openLink when the user explicitly selects another tab", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		let resolveTabs!: (value: BrowserTabsState) => void;
		bridge.getTabs.mockImplementationOnce(
			() => new Promise<BrowserTabsState>((resolve) => { resolveTabs = resolve; }),
		);

		let opening!: Promise<void>;
		act(() => {
			opening = result.current.openLink("https://slow.example.test/page");
		});
		expect(result.current.navState.isLoading).toBe(true);

		await act(async () => {
			await result.current.selectTab("t2");
		});
		expect(result.current.navState.isLoading).toBe(false);

		await act(async () => {
			resolveTabs({
				viewId: "42:sess-1",
				activeTabId: "t1",
				tabs: [
					{ id: "t1", url: "", title: "", active: true },
					{ id: "t2", url: "https://keep.example.test/", title: "Keep", active: false },
				],
			});
			await opening;
		});

		expect(bridge.navigate).not.toHaveBeenCalled();
		expect(bridge.openTab).not.toHaveBeenCalled();
	});

	it("cancels a deferred openLink when the session view is replaced while awaiting getTabs", async () => {
		const bridge = setupBridge();
		vi.spyOn(aoBridge.remotes, "agentBrowserUrl").mockResolvedValue("");
		bridge.getProfile.mockResolvedValue({
			viewId: "42:remote:box-a:ao-1",
			profileId: null,
			temporary: true,
		});
		const origin = { hostId: "box-a", sessionId: "ao-1", proxyBase: "http://127.0.0.1:4000/token" };
		const { result, rerender } = renderHook(
			({ sessionEnded }) =>
				useBrowserView({
					sessionId: "remote:box-a:ao-1",
					origin,
					active: true,
					poppedOut: false,
					sessionEnded,
				}),
			{ initialProps: { sessionEnded: false } },
		);
		await waitFor(() => expect(result.current.viewId).toBe("42:remote:box-a:ao-1"));

		let resolveTabs!: (value: BrowserTabsState) => void;
		bridge.getTabs.mockImplementationOnce(
			() => new Promise<BrowserTabsState>((resolve) => { resolveTabs = resolve; }),
		);

		let opening!: Promise<void>;
		act(() => {
			opening = result.current.openLink("https://slow.example.test/after-end");
		});

		rerender({ sessionEnded: true });
		await waitFor(() => expect(bridge.destroy).toHaveBeenCalledWith("42:remote:box-a:ao-1"));

		await act(async () => {
			resolveTabs({
				viewId: "42:remote:box-a:ao-1",
				activeTabId: "t1",
				tabs: [{ id: "t1", url: "", title: "", active: true }],
			});
			await opening;
		});

		expect(bridge.navigate).not.toHaveBeenCalled();
		expect(bridge.openTab).not.toHaveBeenCalled();
	});

	it("opens a second tab when two openLink calls overlap on a blank tab", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		const blankTabs: BrowserTabsState = {
			viewId: "42:sess-1",
			activeTabId: "t1",
			tabs: [{ id: "t1", url: "", title: "", active: true }],
		};
		let resolveFirst!: (value: BrowserTabsState) => void;
		let resolveSecond!: (value: BrowserTabsState) => void;
		bridge.getTabs
			.mockImplementationOnce(() => new Promise<BrowserTabsState>((resolve) => { resolveFirst = resolve; }))
			.mockImplementationOnce(() => new Promise<BrowserTabsState>((resolve) => { resolveSecond = resolve; }));

		let first!: Promise<void>;
		let second!: Promise<void>;
		act(() => {
			first = result.current.openLink("https://first.example.test/");
			second = result.current.openLink("https://second.example.test/");
		});

		await act(async () => {
			resolveFirst(blankTabs);
			resolveSecond(blankTabs);
			await Promise.all([first, second]);
		});

		expect(bridge.navigate).toHaveBeenCalledTimes(1);
		expect(bridge.navigate).toHaveBeenCalledWith({ viewId: "42:sess-1", url: "https://first.example.test/" });
		expect(bridge.openTab).toHaveBeenCalledTimes(1);
		expect(bridge.openTab).toHaveBeenCalledWith({ viewId: "42:sess-1", url: "https://second.example.test/" });
	});

	it("keeps optimistic loading state while openLink awaits getTabs even if an earlier navigation emits navState", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		let resolveTabs!: (value: BrowserTabsState) => void;
		bridge.getTabs.mockImplementationOnce(
			() => new Promise<BrowserTabsState>((resolve) => { resolveTabs = resolve; }),
		);

		let opening!: Promise<void>;
		act(() => {
			opening = result.current.openLink("https://next.example.test/");
		});
		expect(result.current.navState.isLoading).toBe(true);

		act(() => {
			bridge.emit({
				viewId: "42:sess-1",
				url: "https://earlier.example.test/",
				title: "Earlier",
				canGoBack: false,
				canGoForward: false,
				isLoading: true,
			});
			bridge.emit({
				viewId: "42:sess-1",
				url: "https://earlier.example.test/",
				title: "Earlier",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			});
		});

		expect(result.current.navState.isLoading).toBe(true);

		await act(async () => {
			resolveTabs({
				viewId: "42:sess-1",
				activeTabId: "t1",
				tabs: [{ id: "t1", url: "https://earlier.example.test/", title: "Earlier", active: true }],
			});
			await opening;
		});

		expect(bridge.openTab).toHaveBeenCalledWith({ viewId: "42:sess-1", url: "https://next.example.test/" });
	});

	it("does not overwrite a pending blank tab or let a stopped navigation release a newer blank-tab claim", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		const pendingTabs: BrowserTabsState = {
			viewId: "42:sess-1",
			activeTabId: "t2",
			tabs: [
				{ id: "t1", url: "https://existing.example.test/", title: "Existing", active: false },
				{ id: "t2", url: "", pendingUrl: "https://first.example.test/", title: "", active: true, isLoading: true },
			],
		};
		bridge.getTabs.mockResolvedValueOnce(pendingTabs);
		await act(async () => {
			await result.current.openLink("https://second.example.test/");
		});
		expect(bridge.navigate).not.toHaveBeenCalled();
		expect(bridge.openTab).toHaveBeenCalledWith({ viewId: "42:sess-1", url: "https://second.example.test/" });

		bridge.navigate.mockClear();
		bridge.openTab.mockClear();
		const blankTabs: BrowserTabsState = {
			viewId: "42:sess-1",
			activeTabId: "t1",
			tabs: [{ id: "t1", url: "", title: "", active: true }],
		};
		let resolveAbortedNavigate!: (state: BrowserNavState) => void;
		let resolveSecondNavigate!: (state: BrowserNavState) => void;
		bridge.getTabs.mockResolvedValue(blankTabs);
		bridge.navigate
			.mockImplementationOnce(() => new Promise<BrowserNavState>((resolve) => { resolveAbortedNavigate = resolve; }))
			.mockImplementationOnce(() => new Promise<BrowserNavState>((resolve) => { resolveSecondNavigate = resolve; }));

		let first!: Promise<void>;
		act(() => {
			first = result.current.openLink("https://aborted.example.test/");
		});
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(1));
		await act(async () => {
			await result.current.stop();
		});

		let second!: Promise<void>;
		act(() => {
			second = result.current.openLink("https://kept.example.test/");
		});
		await waitFor(() => expect(bridge.navigate).toHaveBeenCalledTimes(2));

		await act(async () => {
			resolveAbortedNavigate(bridge.stateFor("42:sess-1"));
			await first;
		});

		await act(async () => {
			await result.current.openLink("https://third.example.test/");
		});
		expect(bridge.openTab).toHaveBeenCalledWith({ viewId: "42:sess-1", url: "https://third.example.test/" });

		await act(async () => {
			resolveSecondNavigate({ ...bridge.stateFor("42:sess-1"), url: "https://kept.example.test/" });
			await second;
		});
		expect(bridge.navigate).toHaveBeenCalledTimes(2);
	});

	it("reuses a loading or claimed blank tab when the same slow link is clicked twice", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		const pendingSameLinkTabs: BrowserTabsState = {
			viewId: "42:sess-1",
			activeTabId: "t1",
			tabs: [{ id: "t1", url: "", pendingUrl: "https://slow.example.test/docs", title: "", active: true, isLoading: true }],
		};
		bridge.getTabs.mockResolvedValueOnce(pendingSameLinkTabs);

		await act(async () => {
			await result.current.openLink("https://slow.example.test/docs");
		});
		expect(bridge.selectTab).toHaveBeenCalledWith({ viewId: "42:sess-1", tabId: "t1" });
		expect(bridge.navigate).not.toHaveBeenCalled();
		expect(bridge.openTab).not.toHaveBeenCalled();

		bridge.selectTab.mockClear();
		const blankTabs: BrowserTabsState = {
			viewId: "42:sess-1",
			activeTabId: "t1",
			tabs: [{ id: "t1", url: "", title: "", active: true }],
		};
		let resolveFirstTabs!: (value: BrowserTabsState) => void;
		let resolveSecondTabs!: (value: BrowserTabsState) => void;
		let resolveNavigate!: (state: BrowserNavState) => void;
		bridge.getTabs
			.mockImplementationOnce(() => new Promise<BrowserTabsState>((resolve) => { resolveFirstTabs = resolve; }))
			.mockImplementationOnce(() => new Promise<BrowserTabsState>((resolve) => { resolveSecondTabs = resolve; }));
		bridge.navigate.mockImplementationOnce(() => new Promise<BrowserNavState>((resolve) => { resolveNavigate = resolve; }));

		let first!: Promise<void>;
		let second!: Promise<void>;
		act(() => {
			first = result.current.openLink("https://slow.example.test/same");
			second = result.current.openLink("https://slow.example.test/same");
		});

		await act(async () => {
			resolveFirstTabs(blankTabs);
			await Promise.resolve();
			resolveSecondTabs(blankTabs);
			await second;
		});

		expect(bridge.navigate).toHaveBeenCalledTimes(1);
		expect(bridge.navigate).toHaveBeenCalledWith({ viewId: "42:sess-1", url: "https://slow.example.test/same" });
		expect(bridge.selectTab).toHaveBeenCalledWith({ viewId: "42:sess-1", tabId: "t1" });
		expect(bridge.openTab).not.toHaveBeenCalled();

		await act(async () => {
			resolveNavigate({ ...bridge.stateFor("42:sess-1"), url: "https://slow.example.test/same" });
			await first;
		});
	});

	it("does not leak optimistic navigation state onto a newly opened blank tab", async () => {
		const bridge = setupBridge();
		const { result } = renderHook(() => useBrowserView({ sessionId: "sess-1", active: true, poppedOut: false }));
		await waitFor(() => expect(result.current.viewId).toBe("42:sess-1"));

		let resolveHostPortNavigate!: (state: BrowserNavState) => void;
		bridge.navigate.mockImplementationOnce(
			() => new Promise<BrowserNavState>((resolve) => { resolveHostPortNavigate = resolve; }),
		);

		let hostPortNav!: Promise<void>;
		act(() => {
			hostPortNav = result.current.navigate("localhost:3000");
		});
		expect(result.current.navState.isLoading).toBe(true);
		expect(result.current.navState.pendingUrl).toBe("localhost:3000");

		act(() => {
			bridge.emit({
				viewId: "42:sess-1",
				url: "",
				pendingUrl: "http://localhost:3000/",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: true,
			});
			bridge.emit({
				viewId: "42:sess-1",
				url: "",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			});
		});
		expect(result.current.navState.isLoading).toBe(false);
		expect(result.current.navState.pendingUrl).toBeUndefined();

		await act(async () => {
			resolveHostPortNavigate({ ...bridge.stateFor("42:sess-1"), url: "http://localhost:3000/" });
			await hostPortNav;
		});

		let resolveSearchNavigate!: (state: BrowserNavState) => void;
		bridge.navigate.mockImplementationOnce(
			() => new Promise<BrowserNavState>((resolve) => { resolveSearchNavigate = resolve; }),
		);
		const openedBlankTabs: BrowserTabsState = {
			viewId: "42:sess-1",
			activeTabId: "t2",
			tabs: [
				{ id: "t1", url: "", pendingUrl: "https://www.google.com/search?q=foo+bar", title: "", active: false, isLoading: true },
				{ id: "t2", url: "", title: "", active: true },
			],
		};
		bridge.openTab.mockResolvedValueOnce(openedBlankTabs);

		let searchNav!: Promise<void>;
		act(() => {
			searchNav = result.current.navigate("foo bar");
		});
		expect(result.current.navState.isLoading).toBe(true);

		await act(async () => {
			await result.current.openTab();
			bridge.emit({
				viewId: "42:sess-1",
				url: "",
				title: "",
				canGoBack: false,
				canGoForward: false,
				isLoading: false,
			});
		});

		expect(result.current.navState.isLoading).toBe(false);
		expect(result.current.navState.pendingUrl).toBeUndefined();
		expect(bridge.stop).not.toHaveBeenCalled();

		await act(async () => {
			resolveSearchNavigate({ ...bridge.stateFor("42:sess-1"), url: "" });
			await searchNav;
		});
	});
});
