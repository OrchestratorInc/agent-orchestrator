import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
	BrowserAgentActivityState,
	BrowserDevToolsPlacement,
	BrowserDevToolsState,
	BrowserFindState,
	BrowserNavState,
	BrowserRect,
	BrowserTabState,
	BrowserTabsState,
} from "../../main/browser-view-host";
import type {
	BrowserAnnotationActionInput,
	BrowserAnnotationCancelPayload,
	BrowserAnnotationStatePayload,
	BrowserAnnotationSubmitPayload,
} from "../../shared/browser-annotations";
import type { BrowserProfileViewState } from "../../shared/browser-profiles";
import { aoBridge } from "../lib/bridge";
import { appI18n } from "../i18n";
import { hostLoopbackUrl } from "../lib/loopback";
import { isMacPlatform } from "../lib/platform";
import { subscribeBrowserOverlaySync } from "../lib/browser-overlay-sync";
import { INSPECTOR_SWEEP_END, INSPECTOR_SWEEP_START } from "../lib/inspector-width";

export type { BrowserNavState };

export type ClosedBrowserTab = {
	id: string;
	title: string;
	url: string;
	favicon?: string;
};

const MAX_CLOSED_TABS = 5;

// Mirrors the main process's isBlankBrowserEntry (browser-view-host.ts):
// a freshly-opened tab reports its URL as the literal string "about:blank"
// once its initial load settles, not an empty string — a plain truthiness
// check on `url` treats that as "real" content worth remembering.
function isBlankTabUrl(url: string): boolean {
	return !url || url === "about:blank";
}

function isIdleBlankTab(tab: BrowserTabState | undefined): boolean {
	return Boolean(tab && !tab.remote && isBlankTabUrl(tab.url) && !tab.pendingUrl && !tab.isLoading);
}

function sameBrowserURL(left: string, right: string): boolean {
	try {
		const normalize = (value: string) => {
			const parsed = new URL(value);
			parsed.hostname = parsed.hostname.replace(/^www\./i, "");
			parsed.hash = "";
			return parsed.href;
		};
		return normalize(left) === normalize(right);
	} catch {
		return left === right;
	}
}

function tabMatchesUrl(tab: BrowserTabState, url: string): boolean {
	if (tab.remote) return false;
	if (!isBlankTabUrl(tab.url)) return sameBrowserURL(tab.url, url);
	return Boolean(tab.pendingUrl && sameBrowserURL(tab.pendingUrl, url));
}

const EXPLICIT_URL_SCHEME_RE = /^(?:[a-zA-Z][a-zA-Z\d+\-.]*:\/\/|about:|data:|blob:|javascript:|mailto:)/i;

function matchesOpeningLink(state: BrowserNavState, targetUrl: string): boolean {
	const candidates = EXPLICIT_URL_SCHEME_RE.test(targetUrl)
		? [targetUrl]
		: [targetUrl, `https://${targetUrl}`, `http://${targetUrl}`];
	return candidates.some(
		(candidate) =>
			(Boolean(state.pendingUrl) && sameBrowserURL(state.pendingUrl!, candidate)) ||
			(Boolean(state.url) && sameBrowserURL(state.url, candidate)),
	);
}

function sameBrowserOrigin(left: string, right: string): boolean {
	try {
		return new URL(left).origin === new URL(right).origin;
	} catch {
		return false;
	}
}

type UseBrowserViewOptions = {
	sessionId: string;
	/** Source daemon for preview URLs; omitted for the local daemon. */
	origin?: { hostId: string; sessionId: string; proxyBase: string };
	/** A cloud session, whose agent browser the control plane serves. */
	cloudAgentBrowser?: { baseUrl: string; orgId: string; sessionId: string };
	/** True when this session runs on Cloud, even while Cloud readiness is offline. */
	isCloudSession?: boolean;
	active: boolean;
	poppedOut: boolean;
	/**
	 * When true, daemon-driven preview URLs are suppressed and remote preview
	 * proxies are retired, while manual browsing stays available.
	 */
	previewUnavailable?: boolean;
	/** Destroy this view on unmount instead of retaining it for a session switch. */
	transient?: boolean;
	/** True when the owning session has ended; stops agent-only integrations and resyncs after daemon teardown. */
	sessionEnded?: boolean;
	/**
	 * Preview target driven by the daemon (via `ao preview`, streamed over CDC).
	 * When set, the view navigates here automatically; an empty value clears it.
	 */
	previewUrl?: string;
	/**
	 * Monotonic counter the daemon bumps on every `ao preview` call, even when
	 * previewUrl is unchanged. The view re-navigates whenever it advances, so a
	 * repeated `ao preview <same-url>` still refreshes (and CDC replays of an
	 * unrelated session update, which leave it unchanged, are ignored).
	 */
	previewRevision?: number;
};

export type BrowserViewModel = {
	viewId: string;
	navState: BrowserNavState;
	slotRef: (node: HTMLDivElement | null) => void;
	navigate: (url: string) => Promise<void>;
	/** An address the person typed: a Cloud session's localhost goes to its sandbox's browser. */
	navigateFromAddress?: (url: string) => Promise<void>;
	goBack: () => Promise<void>;
	goForward: () => Promise<void>;
	reload: () => Promise<void>;
	stop: () => Promise<void>;
	findState: BrowserFindState;
	findOpenRequest: number;
	findInPage: (query: string, forward: boolean, newSession: boolean) => Promise<void>;
	stopFindInPage: (focusPage?: boolean) => Promise<void>;
	tabs: BrowserTabState[];
	activeTabId: string;
	tabNotice: string;
	selectTab: (tabId: string) => Promise<void>;
	closeTab: (tabId: string) => Promise<void>;
	muteTab: (tabId: string, muted: boolean) => Promise<void>;
	openTab: (url?: string) => Promise<void>;
	openLink: (url: string) => Promise<void>;
	reorderTabs: (orderedIds: string[]) => void;
	closedTabs: ClosedBrowserTab[];
	reopenClosedTab: (tabId?: string) => Promise<void>;
	devtoolsState: BrowserDevToolsState;
	profileState: BrowserProfileViewState;
	openDevTools: () => Promise<void>;
	closeDevTools: () => Promise<void>;
	setDevToolsPlacement: (placement: BrowserDevToolsPlacement) => Promise<void>;
	agentBrowserActive: boolean;
	agentBrowserActivity: ObservedBrowserAgentActivity | null;
	destroy: () => void;
	annotationMode: boolean;
	annotationState?: Pick<BrowserAnnotationStatePayload, "count" | "screenshotCount" | "hasDraft">;
	setAnnotationMode: (enabled: boolean) => Promise<void>;
	annotationAction?: (action: BrowserAnnotationActionInput["action"]) => Promise<void>;
};

const EMPTY_NAV_STATE: BrowserNavState = {
	viewId: "",
	url: "",
	title: "",
	canGoBack: false,
	canGoForward: false,
	isLoading: false,
};

const EMPTY_TABS_STATE: BrowserTabsState = {
	viewId: "",
	activeTabId: "",
	tabs: [],
};

const EMPTY_TABS: BrowserTabState[] = [];
const EMPTY_CLOSED_TABS: ClosedBrowserTab[] = [];

const EMPTY_DEVTOOLS_STATE: BrowserDevToolsState = {
	viewId: "",
	open: false,
	activeTabId: "",
	placement: "undocked",
};

const EMPTY_FIND_STATE: BrowserFindState = {
	viewId: "",
	tabId: "",
	query: "",
	activeMatchOrdinal: 0,
	matches: 0,
	finalUpdate: true,
};

const EMPTY_PROFILE_STATE: BrowserProfileViewState = {
	viewId: "",
	profileId: null,
	temporary: true,
};

type PreviewTrigger = { revision: number | null; target: string; origin: string; sessionEnded: boolean };

// The native view survives React session switches, so remember which preview
// trigger was already consumed for each session. This prevents switching back
// from reasserting previewUrl over a URL the user manually navigated to.
const consumedPreviewTriggers = new Map<string, PreviewTrigger>();

export function resetConsumedPreviewTriggersForTest(): void {
	consumedPreviewTriggers.clear();
}

// Recently Closed has no main-process backing (unlike live tabs, which
// survive a session switch because they're kept alive in the main process
// and simply re-fetched) — it's built up purely from this hook's own
// bookkeeping. Without this, switching sessions and back lost the list for
// good, even though nothing about it actually changed.
const closedTabsBySession = new Map<string, ClosedBrowserTab[]>();

// The last native view, page and tabs each session showed. A native view
// outlives a session switch, so switching back can show it in the same frame
// instead of waiting for `ensure` to answer: the panel is transparent over a
// live page, so that wait painted the bare window (black) for 100-150 ms.
type CachedNativeView = {
	viewId: string;
	instanceId?: number;
	sessionEnded?: boolean;
	navState: BrowserNavState;
	tabsState: BrowserTabsState;
};
const nativeViewBySession = new Map<string, CachedNativeView>();
const remoteOrCloudSessions = new Set<string>();
const pendingTemporaryCleanupSessions = new Set<string>();

export function resetNativeViewCacheForTest(): void {
	nativeViewBySession.clear();
	remoteOrCloudSessions.clear();
	pendingTemporaryCleanupSessions.clear();
}

// Main reports every view's navigation and tabs, including sessions that are
// not on screen. Keep their cached state current so switching back never shows
// an address bar or tab list from before an agent navigated that page.
function refreshCachedNativeView(viewId: string, update: Partial<Omit<CachedNativeView, "viewId">>): void {
	for (const [sessionId, cached] of nativeViewBySession) {
		if (cached.viewId === viewId) nativeViewBySession.set(sessionId, { ...cached, ...update });
	}
}

export function resetClosedTabsForTest(): void {
	closedTabsBySession.clear();
}

const HIDDEN_RECT: BrowserRect = { x: 0, y: 0, width: 0, height: 0 };

// Keep revisions monotonic across hook remounts. performance.timeOrigin gives a
// newly loaded shell a newer range while staying below Number.MAX_SAFE_INTEGER.
let nextLayoutRevision = Math.floor(globalThis.performance?.timeOrigin ?? Date.now()) * 1_000;

function sameRect(a: BrowserRect, b: BrowserRect): boolean {
	return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function scrollCanMoveSlot(target: EventTarget | null, slot: Element | null): boolean {
	if (!slot || !(target instanceof Node)) return true;
	if (target.nodeType === Node.DOCUMENT_NODE) return true;
	return target.contains(slot);
}

function claimLayoutRevision(): number {
	nextLayoutRevision += 1;
	return nextLayoutRevision;
}

// The live page sits below the transparent shell. styles.css paints the chrome
// (or the translucent window's tint) everywhere except this rect. Last visible
// view owns the hole.
let browserHoleOwner: string | null = null;

function publishBrowserHole(viewId: string, rect: BrowserRect | null): void {
	const root = document.documentElement;
	if (!rect) {
		if (browserHoleOwner !== viewId) return;
		browserHoleOwner = null;
		delete root.dataset.browserHole;
		return;
	}
	browserHoleOwner = viewId;
	root.dataset.browserHole = "true";
	// This runs on every frame of an inspector slide. The hole properties are
	// registered non-inheriting (styles.css) and live on the shell root, whose
	// fill pseudo-element alone reads them, so a write restyles that one element
	// instead of the whole document, as :root custom properties did.
	const shell = document.querySelector<HTMLElement>(".app-shell-root");
	if (!shell) return;
	shell.style.setProperty("--browser-hole-x", `${rect.x}px`);
	shell.style.setProperty("--browser-hole-y", `${rect.y}px`);
	shell.style.setProperty("--browser-hole-w", `${rect.width}px`);
	shell.style.setProperty("--browser-hole-h", `${rect.height}px`);
}

// ResizeHandle.tsx sits at the inspector panel's left edge with a
// `--size-resize-handle-offset` (6px) negative inset. The panel clips to its
// box plus 2px on the left (room for the hover line), so the handle's right half
// (0 to 6px, inside the panel) is what the pointer reaches. That 6px is inside `[data-panel]`, the
// same territory the browser view fills, so without this reserve the native
// view covers the handle at rest and a drag can never start once a page is
// loaded (only continuing an already-started drag is handled elsewhere, via
// the `is-resizing-x` watcher below). Keep in sync with tokens.css.
const RESIZE_HANDLE_RESERVE_PX = 6;

// The inspector rail opens and closes by sweeping a clip across a panel that
// never moves (SessionInspectorRail). A native page cannot be clipped, and
// narrowing it would reflow it every frame, so it shows only while the rail's
// gap is as wide as the panel: once the sweep lands, and not after a close starts.
function inspectorRailSweeping(panel: HTMLElement): boolean {
	if (panel.dataset.slot !== "inspector-container") return false;
	const gap = panel.parentElement?.querySelector<HTMLElement>(':scope > [data-slot="inspector-gap"]');
	if (!gap) return false;
	return gap.getBoundingClientRect().width + 1 < panel.getBoundingClientRect().width;
}

// The native WebContentsView is a window-level overlay, so DOM `overflow:
// hidden` never clips it — it paints wherever the slot's bounding box lands.
function visibleSlotRect(node: HTMLElement): BrowserRect {
	const rect = node.getBoundingClientRect();
	let { left, top, right, bottom } = rect;
	const panel = node.closest<HTMLElement>("[data-panel]");
	if (panel && inspectorRailSweeping(panel)) return { x: left, y: top, width: 0, height: 0 };
	if (panel) {
		const bounds = panel.getBoundingClientRect();
		left = Math.max(left, bounds.left + RESIZE_HANDLE_RESERVE_PX);
		top = Math.max(top, bounds.top);
		right = Math.min(right, bounds.right);
		bottom = Math.min(bottom, bounds.bottom);
	}
	const split = node.closest<HTMLElement>(".session-split");
	if (split) {
		const bounds = split.getBoundingClientRect();
		left = Math.max(left, bounds.left);
		top = Math.max(top, bounds.top);
		if (panel?.dataset.slot !== "inspector-container") right = Math.min(right, bounds.right);
		bottom = Math.min(bottom, bounds.bottom);
	}
	return {
		x: left,
		y: top,
		width: Math.max(0, right - left),
		height: Math.max(0, bottom - top),
	};
}

// `requestFullscreen` (the terminal pane's fullscreen button) promotes an element
// into the DOM top layer, which covers every other DOM node — but not the native
// view, which Chromium composites above the page regardless. The transition also
// leaves the slot's own box untouched, since the top layer does not reflow
// normal-flow siblings, so neither the ResizeObserver nor `resize` fires and the
// view would keep painting at its pre-fullscreen bounds, over the fullscreen
// element and without its own (now hidden) toolbar. Nothing outside the
// fullscreen subtree is visible, so hide the view unless the slot is inside it.
function hiddenByFullscreen(node: HTMLElement): boolean {
	// Truthy, not `!== null`: the spec says null, but jsdom (and older engines)
	// leave `fullscreenElement` undefined when nothing is fullscreen.
	const fullscreen = document.fullscreenElement;
	return Boolean(fullscreen) && !fullscreen!.contains(node);
}

/** An agent command event, marked with whether its start arrived while this
 *  session's view was the one on screen. A command that began while the user
 *  was elsewhere and finishes after they switch in is not theirs to reveal. */
export type ObservedBrowserAgentActivity = BrowserAgentActivityState & { startObserved: boolean };

export function useBrowserView({
	sessionId,
	origin,
	cloudAgentBrowser,
	isCloudSession,
	active,
	poppedOut,
	previewUnavailable,
	transient,
	sessionEnded,
	previewUrl,
	previewRevision,
}: UseBrowserViewOptions): BrowserViewModel {
	if (origin || cloudAgentBrowser || isCloudSession) {
		remoteOrCloudSessions.add(sessionId);
	}
	const isRemoteOrCloudRef = useRef(Boolean(origin || cloudAgentBrowser || isCloudSession || remoteOrCloudSessions.has(sessionId)));
	isRemoteOrCloudRef.current = Boolean(origin || cloudAgentBrowser || isCloudSession || remoteOrCloudSessions.has(sessionId));
	const lifecycleRef = useRef({ sessionId, sessionEnded: Boolean(sessionEnded) });
	lifecycleRef.current = { sessionId, sessionEnded: Boolean(sessionEnded) };
	const transientClosedRef = useRef(false);
	const [lifecycleSync, setLifecycleSync] = useState(() => ({
		sessionId,
		sessionEnded: Boolean(sessionEnded),
	}));
	const prevLifecycleRef = useRef({ sessionId, sessionEnded: Boolean(sessionEnded) });
	const [viewId, setViewId] = useState("");
	const [viewInstanceId, setViewInstanceId] = useState<number | undefined>(undefined);
	const [navState, setNavState] = useState<BrowserNavState>(EMPTY_NAV_STATE);
	const [annotationMode, setAnnotationModeState] = useState(false);
	const [annotationState, setAnnotationState] = useState({ count: 0, screenshotCount: 0, hasDraft: false });
	const [tabsState, setTabsState] = useState<BrowserTabsState>(EMPTY_TABS_STATE);
	// Display-only tab order (drag-to-reorder). Re-projected onto every incoming
	// tabsState push below, since the main process's own tab order is not
	// authoritative and browser:tabsState pushes on every nav/title event.
	const [tabOrder, setTabOrder] = useState<string[]>([]);
	const [devtoolsState, setDevtoolsState] = useState<BrowserDevToolsState>(EMPTY_DEVTOOLS_STATE);
	const [findState, setFindState] = useState<BrowserFindState>(EMPTY_FIND_STATE);
	const [findOpenRequest, setFindOpenRequest] = useState(0);
	const [profileState, setProfileState] = useState<BrowserProfileViewState>(EMPTY_PROFILE_STATE);
	const [tabNotice, setTabNotice] = useState("");
	const [closedTabs, setClosedTabs] = useState<ClosedBrowserTab[]>([]);
	const [agentBrowserActive, setAgentBrowserActive] = useState(false);
	const [agentBrowserActivity, setAgentBrowserActivity] = useState<ObservedBrowserAgentActivity | null>(null);
	const [openingLink, setOpeningLink] = useState<{ token: number; url: string; dispatched: boolean; tabId?: string } | null>(null);
	const openingLinkTokenRef = useRef(0);
	const openLinkCancelGenerationRef = useRef(0);
	const claimedBlankTabRef = useRef<{ tabId: string; url: string } | null>(null);
	const cancelPendingOpenLinks = useCallback(() => {
		openingLinkTokenRef.current += 1;
		openLinkCancelGenerationRef.current += 1;
		claimedBlankTabRef.current = null;
		setOpeningLink(null);
	}, []);
	const observedCommandStartsRef = useRef(new Set<string>());
	const [stateSessionId, setStateSessionId] = useState(sessionId);
	const slotNodeRef = useRef<HTMLDivElement | null>(null);
	const viewIdRef = useRef("");
	const viewInstanceIdRef = useRef<number | undefined>(undefined);
	const annotationModeRef = useRef(false);
	const activeRef = useRef(active);
	const poppedOutRef = useRef(poppedOut);
	const frameRef = useRef<number | null>(null);
	const appliedLayoutRevisionRef = useRef(0);
	const settleTimerRef = useRef<number | null>(null);
	// What the last setBounds told main, so a scroll that moved nothing sends nothing.
	const lastSentBoundsRef = useRef<{ viewId: string; rect: BrowserRect; visible: boolean } | null>(null);
	// The queued measure came only from scrolling; any other trigger clears it.
	const scrollOnlyMeasureRef = useRef(false);
	const observerRef = useRef<ResizeObserver | null>(null);
	const previewTriggerRef = useRef<PreviewTrigger | null>(null);
	const tabNoticeTimerRef = useRef<number | null>(null);
	const tabsStateRef = useRef(tabsState);
	const hasNativeBrowser = Boolean(window.ao?.browser);

	useEffect(() => {
		activeRef.current = active;
	}, [active]);

	useEffect(() => {
		tabsStateRef.current = tabsState;
	}, [tabsState]);

	useEffect(() => {
		annotationModeRef.current = annotationMode;
	}, [annotationMode]);

	const showTabNotice = useCallback((message: string) => {
		setTabNotice(message);
		if (tabNoticeTimerRef.current !== null) window.clearTimeout(tabNoticeTimerRef.current);
		tabNoticeTimerRef.current = window.setTimeout(() => {
			tabNoticeTimerRef.current = null;
			setTabNotice("");
		}, 3_000);
	}, []);

	// Single choke point for every closedTabs mutation, so the module-level
	// per-session cache (closedTabsBySession) can never drift from what's
	// actually shown.
	const updateClosedTabs = useCallback(
		(updater: (current: ClosedBrowserTab[]) => ClosedBrowserTab[]) => {
			const current = closedTabsBySession.get(sessionId) ?? [];
			const next = updater(current);
			closedTabsBySession.set(sessionId, next);
			setClosedTabs(next);
		},
		[sessionId],
	);

	const sendHiddenBounds = useCallback((id = viewIdRef.current) => {
		if (!id) return;
		publishBrowserHole(id, null);
		lastSentBoundsRef.current = { viewId: id, rect: HIDDEN_RECT, visible: false };
		window.ao?.browser.setBounds({
			viewId: id,
			revision: claimLayoutRevision(),
			rect: HIDDEN_RECT,
			visible: false,
		});
	}, []);

	// onlyIfChanged is for scroll-driven measures alone. Main can hide a view on
	// its own (clearing the page, closing the last tab), so every other trigger
	// always re-sends the geometry.
	const measureAndSend = useCallback((onlyIfChanged = false) => {
		// measureAndSend runs both from the scheduleMeasure() rAF callback and as a
		// direct synchronous call (parking on overlay open, the settle timer). A
		// direct call may land while a scheduled frame is still queued, so cancel
		// that live handle rather than blindly nulling it — otherwise the
		// scheduleMeasure() dedupe guard and cancelScheduledMeasure() cleanup would
		// both trust a frameRef that no longer reflects the pending frame.
		if (frameRef.current !== null) {
			if (window.cancelAnimationFrame) window.cancelAnimationFrame(frameRef.current);
			window.clearTimeout(frameRef.current);
		}
		frameRef.current = null;
		const id = viewIdRef.current;
		const node = slotNodeRef.current;
		if (!id) return;
		if (!activeRef.current || !node || !node.isConnected || hiddenByFullscreen(node)) {
			// A hidden view stays hidden while the page scrolls: say so once.
			const last = lastSentBoundsRef.current;
			if (onlyIfChanged && last?.viewId === id && !last.visible) return;
			sendHiddenBounds(id);
			return;
		}
		const rect = visibleSlotRect(node);
		const visible = rect.width > 0 && rect.height > 0;
		const last = lastSentBoundsRef.current;
		if (onlyIfChanged && last?.viewId === id && last.visible === visible && sameRect(last.rect, rect)) return;
		const payload = { viewId: id, revision: claimLayoutRevision(), rect, visible };
		lastSentBoundsRef.current = { viewId: id, rect, visible };
		publishBrowserHole(id, payload.visible ? rect : null);
		window.ao?.browser.setBounds(payload);
	}, [sendHiddenBounds]);

	const cancelScheduledMeasure = useCallback(() => {
		if (frameRef.current === null) return;
		if (window.cancelAnimationFrame) {
			window.cancelAnimationFrame(frameRef.current);
		}
		window.clearTimeout(frameRef.current);
		frameRef.current = null;
	}, []);

	const scheduleMeasure = useCallback(() => {
		scrollOnlyMeasureRef.current = false;
		if (frameRef.current !== null) return;
		frameRef.current = window.requestAnimationFrame
			? window.requestAnimationFrame(() => measureAndSend(scrollOnlyMeasureRef.current))
			: window.setTimeout(() => measureAndSend(scrollOnlyMeasureRef.current), 16);
	}, [measureAndSend]);

	// Scrolling only moves the slot when the document or an element containing
	// it scrolls; chat, terminal and list scrolling beside it cannot.
	const scheduleScrollMeasure = useCallback((event: Event) => {
		if (!scrollCanMoveSlot(event.target, slotNodeRef.current)) return;
		if (frameRef.current !== null) return;
		scrollOnlyMeasureRef.current = true;
		frameRef.current = window.requestAnimationFrame
			? window.requestAnimationFrame(() => measureAndSend(scrollOnlyMeasureRef.current))
			: window.setTimeout(() => measureAndSend(scrollOnlyMeasureRef.current), 16);
	}, [measureAndSend]);

	// A ResizeObserver only fires on size changes, so a position-only layout shift
	// leaves the native overlay at stale bounds: entering/leaving pop-out moves the
	// slot into a different panel, and opening the inspector (what `ao preview`
	// does) reflows the slot's x without changing the observed node's box size.
	// Neither fires the observer, so the view visibly spills over the sidebar/
	// terminal until an unrelated window resize re-measures it. Re-measure now and
	// again once the panel transition has settled (~240ms) so the final geometry
	// always wins.
	const scheduleSettleMeasure = useCallback(() => {
		scheduleMeasure();
		if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
		settleTimerRef.current = window.setTimeout(() => {
			settleTimerRef.current = null;
			measureAndSend();
		}, 280);
	}, [measureAndSend, scheduleMeasure]);

	const slotRef = useCallback(
		(node: HTMLDivElement | null) => {
			observerRef.current?.disconnect();
			slotNodeRef.current = node;
			if (!node) {
				sendHiddenBounds();
				return;
			}
			const observer = new ResizeObserver(scheduleMeasure);
			observer.observe(node);
			// The inspector column keeps a stable width and slides on `x`; the
			// layout gap's width is what actually changes every spring frame.
			// Observing it re-measures through the whole animation so the native
			// view tracks the sliding rail instead of lagging at the last size.
			const column = node.closest("[data-panel]");
			if (column) observer.observe(column);
			const gap = node.closest(".session-split")?.querySelector("[data-slot='inspector-gap']");
			if (gap) observer.observe(gap);
			observerRef.current = observer;
			// Ref handoffs run old-node -> null -> new-node in one React commit. Send
			// the replacement geometry immediately so the native view is restored in
			// the same event-loop turn instead of remaining parked for a painted frame.
			measureAndSend();
			scheduleMeasure();
		},
		[measureAndSend, scheduleMeasure, sendHiddenBounds],
	);

	useEffect(() => {
		return window.ao?.browser.onBoundsApplied((result) => {
			if (result.viewId !== viewIdRef.current || result.revision <= appliedLayoutRevisionRef.current) return;
			appliedLayoutRevisionRef.current = result.revision;
		});
	}, []);

	useEffect(() => {
		let disposed = false;
		transientClosedRef.current = false;
		// Preview revisions are scoped to a session. A native view survives session
		// switches, so seed from the per-session consumed trigger to avoid
		// reasserting previewUrl over manual navigation on switch-back.
		const consumedTrigger = hasNativeBrowser ? (consumedPreviewTriggers.get(sessionId) ?? null) : null;
		const carriedTrigger =
			consumedTrigger && !lifecycleRef.current.sessionEnded && consumedTrigger.sessionEnded
				? { ...consumedTrigger, sessionEnded: false }
				: consumedTrigger;
		previewTriggerRef.current = carriedTrigger;
		if (hasNativeBrowser && carriedTrigger && carriedTrigger !== consumedTrigger) {
			consumedPreviewTriggers.set(sessionId, carriedTrigger);
		}
		const cached = hasNativeBrowser ? nativeViewBySession.get(sessionId) : undefined;
		// The view this run owns, so its cleanup never hides or clears the next
		// session's view, which the switch below may already have shown.
		let ownViewId = cached?.viewId ?? "";
		if (cached) {
			viewIdRef.current = cached.viewId;
			viewInstanceIdRef.current = cached.instanceId;
		} else {
			viewInstanceIdRef.current = undefined;
		}
		setStateSessionId(sessionId);
		setLifecycleSync({ sessionId, sessionEnded: lifecycleRef.current.sessionEnded });
		setViewId(cached?.viewId ?? "");
		setViewInstanceId(cached?.instanceId);
		setNavState(cached?.navState ?? EMPTY_NAV_STATE);
		setTabsState(cached?.tabsState ?? EMPTY_TABS_STATE);
		// Tab ids (`t1`, `t2`, ...) restart per session, so a stale order from the
		// previous session could otherwise silently reapply to the new one.
		setTabOrder([]);
		setDevtoolsState(EMPTY_DEVTOOLS_STATE);
		setFindState(EMPTY_FIND_STATE);
		setFindOpenRequest(0);
		setProfileState(EMPTY_PROFILE_STATE);
		setTabNotice("");
		// Restore this session's own Recently Closed list rather than wiping it —
		// switching away and back should find it exactly as it was, same as the
		// live tabs the native view already keeps.
		setClosedTabs(closedTabsBySession.get(sessionId) ?? []);
		setAgentBrowserActive(false);
		setAgentBrowserActivity(null);
		cancelPendingOpenLinks();
		observedCommandStartsRef.current.clear();
		if (tabNoticeTimerRef.current !== null) {
			window.clearTimeout(tabNoticeTimerRef.current);
			tabNoticeTimerRef.current = null;
		}
		if (!hasNativeBrowser) {
			const state = {
				...EMPTY_NAV_STATE,
				viewId: `preview-${sessionId}`,
				url: "",
				title: "",
			};
			viewIdRef.current = state.viewId;
			setViewId(state.viewId);
			setNavState(state);
			setDevtoolsState((current) => ({
				...current,
				viewId: state.viewId,
				activeTabId: "",
			}));
			setProfileState({
				viewId: state.viewId,
				profileId: null,
				temporary: true,
			});
			return () => {
				disposed = true;
				viewIdRef.current = "";
			};
		}
		void window.ao?.browser.ensure(sessionId, false).then(async (state) => {
			if (disposed) {
				if (transient) {
					window.ao?.browser.destroy(state.viewId);
				}
				return;
			}
			let activeState = state;
			let initialProfile: BrowserProfileViewState | undefined;
			const needsTemporaryCleanup =
				lifecycleRef.current.sessionEnded &&
				isRemoteOrCloudRef.current &&
				(cached?.sessionEnded === false || pendingTemporaryCleanupSessions.has(sessionId));
			if (needsTemporaryCleanup) {
				pendingTemporaryCleanupSessions.add(sessionId);
				initialProfile = await window.ao?.browser.getProfile(state.viewId).catch(() => undefined);
				if (disposed) return;
				if (initialProfile?.temporary) {
					sendHiddenBounds(state.viewId);
					window.ao?.browser.destroy(state.viewId);
					cancelPendingOpenLinks();
					pendingTemporaryCleanupSessions.delete(sessionId);
					consumedPreviewTriggers.delete(sessionId);
					previewTriggerRef.current = null;
					closedTabsBySession.delete(sessionId);
					nativeViewBySession.delete(sessionId);
					setClosedTabs([]);
					const fresh = await window.ao?.browser.ensure(sessionId, false);
					if (!fresh || disposed) return;
					activeState = fresh;
					initialProfile = undefined;
				} else if (initialProfile) {
					pendingTemporaryCleanupSessions.delete(sessionId);
				}
			}
			const recreatedWhileAway =
				cached?.instanceId !== undefined &&
				activeState.instanceId !== undefined &&
				activeState.instanceId !== cached.instanceId;
			viewIdRef.current = activeState.viewId;
			viewInstanceIdRef.current = activeState.instanceId;
			ownViewId = activeState.viewId;
			if (recreatedWhileAway) {
				consumedPreviewTriggers.delete(sessionId);
				previewTriggerRef.current = null;
				closedTabsBySession.delete(sessionId);
				setClosedTabs([]);
			}
			setViewId(activeState.viewId);
			setViewInstanceId(activeState.instanceId);
			setNavState(activeState);
			if (initialProfile && viewIdRef.current === initialProfile.viewId) {
				setProfileState(initialProfile);
			} else {
				void window.ao?.browser
					.getProfile(activeState.viewId)
					.then((profile) => {
						if (!disposed && viewIdRef.current === profile.viewId) setProfileState(profile);
					})
					.catch(() => undefined);
			}
			void window.ao?.browser
				.getTabs(activeState.viewId)
				.then((tabs) => {
					if (!disposed && viewIdRef.current === tabs.viewId) setTabsState(tabs);
				})
				.catch(() => undefined);
			void window.ao?.browser
				.getFindState(activeState.viewId)
				.then((find) => {
					if (!disposed && viewIdRef.current === find.viewId) setFindState(find);
				})
				.catch(() => undefined);
			scheduleSettleMeasure();
		});
		return () => {
			disposed = true;
			openLinkCancelGenerationRef.current += 1;
			claimedBlankTabRef.current = null;
			if (transient) {
				transientClosedRef.current = true;
				consumedPreviewTriggers.delete(sessionId);
				closedTabsBySession.delete(sessionId);
				nativeViewBySession.delete(sessionId);
			}
			const id = ownViewId;
			if (id) {
				if (annotationModeRef.current) {
					void window.ao?.browser.setAnnotationMode({
						viewId: id,
						enabled: false,
					});
					setAnnotationModeState(false);
				}
				if (transient) {
					window.ao?.browser.destroy(id);
				} else if (viewIdRef.current === id) {
					// Otherwise a session switch already took over this view and
					// hides it once the destination's view is shown.
					sendHiddenBounds(id);
				}
			}
			if (viewIdRef.current === id) viewIdRef.current = "";
		};
	}, [
		cancelPendingOpenLinks,
		hasNativeBrowser,
		scheduleSettleMeasure,
		sendHiddenBounds,
		sessionId,
		transient,
	]);

	useEffect(() => {
		const prev = prevLifecycleRef.current;
		const endedNow = Boolean(sessionEnded);
		prevLifecycleRef.current = { sessionId, sessionEnded: endedNow };
		if (prev.sessionId !== sessionId || prev.sessionEnded === endedNow) return;
		if (!endedNow) {
			pendingTemporaryCleanupSessions.delete(sessionId);
			const prevTrigger = previewTriggerRef.current ?? consumedPreviewTriggers.get(sessionId) ?? null;
			if (prevTrigger) {
				const carried = { ...prevTrigger, sessionEnded: false };
				previewTriggerRef.current = carried;
				consumedPreviewTriggers.set(sessionId, carried);
			}
			setLifecycleSync({ sessionId, sessionEnded: false });
			return;
		}
		if (viewIdRef.current) {
			void window.ao?.browser.setAnnotationMode({
				viewId: viewIdRef.current,
				enabled: false,
			});
			setAnnotationModeState(false);
		}
		if (!hasNativeBrowser) {
			setLifecycleSync({ sessionId, sessionEnded: true });
			return;
		}
		let cancelled = false;
		const prevViewId = viewIdRef.current;
		const prevInstanceId = viewInstanceIdRef.current;
		if (isRemoteOrCloudRef.current) {
			pendingTemporaryCleanupSessions.add(sessionId);
		}
		void window.ao?.browser.ensure(sessionId, false).then(async (state) => {
			if (cancelled || lifecycleRef.current.sessionId !== sessionId) return;
			const initialProfile = await window.ao?.browser.getProfile(state.viewId).catch(() => undefined);
			if (cancelled || lifecycleRef.current.sessionId !== sessionId) return;
			if (isRemoteOrCloudRef.current && initialProfile?.temporary) {
				sendHiddenBounds(state.viewId);
				window.ao?.browser.destroy(state.viewId);
				cancelPendingOpenLinks();
				pendingTemporaryCleanupSessions.delete(sessionId);
				consumedPreviewTriggers.delete(sessionId);
				previewTriggerRef.current = null;
				closedTabsBySession.delete(sessionId);
				nativeViewBySession.delete(sessionId);
				setClosedTabs([]);
				const fresh = await window.ao?.browser.ensure(sessionId, false);
				if (!fresh || cancelled || lifecycleRef.current.sessionId !== sessionId) return;
				viewIdRef.current = fresh.viewId;
				viewInstanceIdRef.current = fresh.instanceId;
				setViewId(fresh.viewId);
				setViewInstanceId(fresh.instanceId);
				setNavState(fresh);
				const freshTabs = await window.ao?.browser.getTabs(fresh.viewId).catch(() => undefined);
				if (cancelled || lifecycleRef.current.sessionId !== sessionId) return;
				if (freshTabs && viewIdRef.current === freshTabs.viewId) setTabsState(freshTabs);
				void window.ao?.browser
					.getProfile(fresh.viewId)
					.then((profile) => {
						if (!cancelled && viewIdRef.current === profile.viewId) setProfileState(profile);
					})
					.catch(() => undefined);
				void window.ao?.browser
					.getFindState(fresh.viewId)
					.then((find) => {
						if (!cancelled && viewIdRef.current === find.viewId) setFindState(find);
					})
					.catch(() => undefined);
				setLifecycleSync({ sessionId, sessionEnded: true });
				scheduleSettleMeasure();
				return;
			}
			if (initialProfile) {
				pendingTemporaryCleanupSessions.delete(sessionId);
			}
			viewIdRef.current = state.viewId;
			viewInstanceIdRef.current = state.instanceId;
			setViewId(state.viewId);
			setViewInstanceId(state.instanceId);
			setNavState(state);
			if (initialProfile && viewIdRef.current === initialProfile.viewId) setProfileState(initialProfile);
			const tabs =
				(await window.ao?.browser.detachAgentTabs?.(state.viewId).catch(() => undefined)) ??
				(await window.ao?.browser.getTabs(state.viewId).catch(() => undefined));
			if (cancelled || lifecycleRef.current.sessionId !== sessionId) return;
			if (tabs && viewIdRef.current === tabs.viewId) setTabsState(tabs);
			const targetRecreated =
				prevInstanceId !== undefined && state.instanceId !== undefined
					? state.instanceId !== prevInstanceId
					: Boolean(prevViewId && state.viewId !== prevViewId) ||
						!(
							state.url ||
							(tabs && (tabs.tabs.length > 1 || tabs.tabs.some((tab) => !isBlankTabUrl(tab.url))))
						);
			if (targetRecreated) {
				consumedPreviewTriggers.delete(sessionId);
				previewTriggerRef.current = null;
				closedTabsBySession.delete(sessionId);
				setClosedTabs([]);
			} else {
				const prevTrigger = previewTriggerRef.current ?? consumedPreviewTriggers.get(sessionId) ?? null;
				if (prevTrigger) {
					const carried = { ...prevTrigger, sessionEnded: true };
					previewTriggerRef.current = carried;
					consumedPreviewTriggers.set(sessionId, carried);
				}
			}
			void window.ao?.browser
				.getFindState(state.viewId)
				.then((find) => {
					if (!cancelled && viewIdRef.current === find.viewId) setFindState(find);
				})
				.catch(() => undefined);
			setLifecycleSync({ sessionId, sessionEnded: true });
			scheduleSettleMeasure();
		});
		return () => {
			cancelled = true;
		};
	}, [cancelPendingOpenLinks, hasNativeBrowser, scheduleSettleMeasure, sendHiddenBounds, sessionEnded, sessionId]);

	// Swap native views as the destination session first paints: show its
	// cached view, then hide the departing one, so no frame shows neither.
	// Measure in that first frame, not at commit: the commit's layout is not
	// final (the address bar renders inline until its top-bar host is known),
	// and measuring there placed the page 36 px low for ~100 ms.
	const shownSessionRef = useRef(sessionId);
	useLayoutEffect(() => {
		if (shownSessionRef.current === sessionId) return;
		shownSessionRef.current = sessionId;
		const cached = hasNativeBrowser ? nativeViewBySession.get(sessionId) : undefined;
		if (!cached) return;
		const previous = viewIdRef.current;
		viewIdRef.current = cached.viewId;
		activeRef.current = active;
		let frame: number | null = window.requestAnimationFrame(() => {
			frame = null;
			// `ensure` may already have answered with a new view for this session;
			// it shows that one. Either way the departing view must go.
			if (viewIdRef.current === cached.viewId) measureAndSend();
			if (previous && previous !== viewIdRef.current) sendHiddenBounds(previous);
		});
		return () => {
			if (frame === null) return;
			window.cancelAnimationFrame(frame);
			if (previous && previous !== cached.viewId) sendHiddenBounds(previous);
		};
	}, [active, hasNativeBrowser, measureAndSend, sendHiddenBounds, sessionId]);

	useEffect(() => {
		if (!hasNativeBrowser || stateSessionId !== sessionId || !viewId) return;
		nativeViewBySession.set(sessionId, {
			viewId,
			instanceId: viewInstanceIdRef.current,
			sessionEnded: Boolean(sessionEnded) && !pendingTemporaryCleanupSessions.has(sessionId),
			navState,
			tabsState,
		});
	}, [hasNativeBrowser, navState, sessionEnded, sessionId, stateSessionId, tabsState, viewId]);

	useEffect(() => {
		return window.ao?.browser.onNavState((state) => {
			if (state.viewId !== viewIdRef.current) {
				refreshCachedNativeView(state.viewId, { navState: state });
				return;
			}
			setNavState(state);
			// Once the main process reports the loading or committed state for this
			// navigation, hand off cleanly from the optimistic link-open state.
			setOpeningLink((current) => {
				if (!current || !current.dispatched) return current;
				return matchesOpeningLink(state, current.url) ? null : current;
			});
		});
	}, []);

	useEffect(() => {
		return window.ao?.browser.onFindState((state) => {
			if (state.viewId !== viewIdRef.current) return;
			setFindState(state);
		});
	}, []);

	useEffect(() => {
		return window.ao?.browser.onFindOpen((state) => {
			if (state.viewId !== viewIdRef.current) return;
			setFindState(state);
			setFindOpenRequest((current) => current + 1);
		});
	}, []);

	useEffect(() => {
		return window.ao?.browser.onTabsState((state) => {
			if (state.viewId !== viewIdRef.current) {
				refreshCachedNativeView(state.viewId, { tabsState: state });
				return;
			}
			tabsStateRef.current = state;
			if (claimedBlankTabRef.current) {
				const claimed = state.tabs.find((tab) => tab.id === claimedBlankTabRef.current!.tabId);
				if (!isIdleBlankTab(claimed)) {
					claimedBlankTabRef.current = null;
				}
			}
			setTabsState(state);
			const change = state.change;
			if (change?.kind === "popup") {
				showTabNotice("Opened new tab");
				return;
			}
			if (change?.kind !== "closed" || !change.tab || isBlankTabUrl(change.tab.url)) return;
			const { id, title, url, favicon } = change.tab;
			updateClosedTabs((current) => [
				{ id, title, url, favicon },
				...current.filter((tab) => tab.id !== id),
			].slice(0, MAX_CLOSED_TABS));
		});
	}, [showTabNotice, updateClosedTabs]);

	// Re-project the persisted display order onto every incoming tabsState push:
	// browser:tabsState fires on every nav/title-update/loading-state change for
	// any tab, so a one-shot local reorder would otherwise be clobbered by the
	// very next push. New tabs (via "+", popups, agent tab-new) append at the end.
	useEffect(() => {
		const incomingIds = tabsState.tabs.map((tab) => tab.id);
		setTabOrder((prev) => {
			const kept = prev.filter((id) => incomingIds.includes(id));
			const added = incomingIds.filter((id) => !kept.includes(id));
			return kept.length === prev.length && added.length === 0 ? prev : [...kept, ...added];
		});
	}, [tabsState.tabs]);

	const tabs = useMemo(() => {
		const byId = new Map(tabsState.tabs.map((tab) => [tab.id, tab]));
		return tabOrder.map((id) => byId.get(id)).filter((tab): tab is BrowserTabState => Boolean(tab));
	}, [tabOrder, tabsState.tabs]);

	const reorderTabs = useCallback((orderedIds: string[]) => setTabOrder(orderedIds), []);

	useEffect(() => {
		return window.ao?.browser.onDevToolsState((state) => {
			if (state.viewId !== viewIdRef.current) return;
			setDevtoolsState(state);
		});
	}, []);

	useEffect(() => {
		return window.ao?.browser.onProfileState((state) => {
			if (state.viewId !== viewIdRef.current) return;
			setProfileState(state);
		});
	}, []);

	useEffect(() => {
		return window.ao?.browser.onAgentActivity((state) => {
			if (state.viewId !== viewIdRef.current) return;
			const starts = observedCommandStartsRef.current;
			let startObserved = false;
			if (state.commandId) {
				if (state.phase === "started") starts.add(state.commandId);
				startObserved = starts.has(state.commandId);
				if (state.phase === "finished") starts.delete(state.commandId);
				// Bound memory if a finish is ever lost.
				if (starts.size > 64) starts.delete(starts.values().next().value!);
			}
			setAgentBrowserActive(state.active);
			setAgentBrowserActivity({ ...state, startObserved });
		});
	}, []);

	useEffect(
		() => () => {
			if (tabNoticeTimerRef.current !== null) window.clearTimeout(tabNoticeTimerRef.current);
		},
		[],
	);

	useLayoutEffect(() => {
		if (active) {
			scheduleSettleMeasure();
		} else {
			sendHiddenBounds();
		}
	}, [active, navState.url, poppedOut, scheduleSettleMeasure, sendHiddenBounds]);

	useEffect(() => {
		if (poppedOutRef.current === poppedOut) return;
		poppedOutRef.current = poppedOut;
		if (!hasNativeBrowser || !activeRef.current) {
			scheduleSettleMeasure();
			return;
		}
		measureAndSend();
		window.setTimeout(() => {
			measureAndSend();
		}, 0);
		scheduleSettleMeasure();
	}, [hasNativeBrowser, measureAndSend, poppedOut, scheduleSettleMeasure]);

	useEffect(() => {
		if (!hasNativeBrowser) return;
		let isResizing = document.body.classList.contains("is-resizing-x");
		const updateResize = () => {
			const wasResizing = isResizing;
			isResizing = document.body.classList.contains("is-resizing-x");
			if (wasResizing !== isResizing) scheduleSettleMeasure();
		};
		const unsubscribeOverlay = subscribeBrowserOverlaySync();
		updateResize();
		// useResizable.ts toggles `is-resizing-x` on <body> (outside React) while the
		// inspector's own drag handle is held. The handle captures its pointer in
		// useResizable, so we only need to keep the native bounds synchronized here.
		// A dedicated, non-subtree observer keeps this cheap: unlike the overlay observer's `data-state`,
		// `class` churns on nearly every render throughout the app, so watching it
		// subtree-wide would run `update()` far more often than the dialog/menu case.
		const resizeObserver = new MutationObserver(updateResize);
		resizeObserver.observe(document.body, {
			attributes: true,
			attributeFilter: ["class"],
		});
		return () => {
			unsubscribeOverlay();
			resizeObserver.disconnect();
		};
	}, [hasNativeBrowser, scheduleSettleMeasure]);

	// The inspector opens and closes as the rail's gap animates its width while
	// a clip sweeps across the panel. The native page is not a DOM node, so it
	// follows only through setBounds: it must hide the frame a close starts and
	// show the frame an open lands (visibleSlotRect), which resize observers
	// would see late. Track every frame of the sweep instead.
	useEffect(() => {
		if (!hasNativeBrowser) return;
		const running = new Set<string>();
		let frame: number | null = null;
		let deadline = 0;
		const isInspectorSlide = (event: TransitionEvent) => {
			const slot = event.target instanceof Element ? event.target.getAttribute("data-slot") : null;
			return (slot === "inspector-gap" || slot === "inspector-container") &&
				(event.propertyName === "width" || event.propertyName === "transform");
		};
		// Only while the page is on screen: a hidden view would otherwise be
		// re-parked through IPC on every frame of a Summary or Files slide.
		const step = () => {
			frame = null;
			if (!activeRef.current) return;
			measureAndSend();
			// Past the backstop, forget motions whose end never came (a rail
			// unmounted mid-sweep), so they cannot hold back later settles.
			if (performance.now() >= deadline) running.clear();
			if (running.size > 0) frame = window.requestAnimationFrame(step);
		};
		const onRun = (event: TransitionEvent) => {
			if (!isInspectorSlide(event) || !activeRef.current) return;
			running.add(`${(event.target as Element).getAttribute("data-slot")}:${event.propertyName}`);
			// Backstop for a transition whose end event never arrives (hidden window).
			deadline = performance.now() + 1_000;
			if (frame === null) frame = window.requestAnimationFrame(step);
		};
		const onSweepStart = () => {
			if (!activeRef.current) return;
			running.add("sweep");
			deadline = performance.now() + 1_000;
			if (frame === null) frame = window.requestAnimationFrame(step);
		};
		const onSweepEnd = () => settle("sweep");
		const onEnd = (event: TransitionEvent) => {
			if (!isInspectorSlide(event)) return;
			settle(`${(event.target as Element).getAttribute("data-slot")}:${event.propertyName}`);
		};
		function settle(key: string) {
			running.delete(key);
			if (running.size > 0) return;
			// The slide has landed: send the final rect now and drop the frame
			// already queued for it.
			if (frame !== null) {
				window.cancelAnimationFrame(frame);
				frame = null;
			}
			if (activeRef.current) measureAndSend();
		}
		document.addEventListener("transitionrun", onRun);
		document.addEventListener("transitionend", onEnd);
		document.addEventListener("transitioncancel", onEnd);
		document.addEventListener(INSPECTOR_SWEEP_START, onSweepStart);
		document.addEventListener(INSPECTOR_SWEEP_END, onSweepEnd);
		return () => {
			document.removeEventListener("transitionrun", onRun);
			document.removeEventListener("transitionend", onEnd);
			document.removeEventListener("transitioncancel", onEnd);
			document.removeEventListener(INSPECTOR_SWEEP_START, onSweepStart);
			document.removeEventListener(INSPECTOR_SWEEP_END, onSweepEnd);
			if (frame !== null) window.cancelAnimationFrame(frame);
		};
	}, [hasNativeBrowser, measureAndSend]);

	useEffect(() => {
		const handle = () => scheduleMeasure();
		// Fullscreen animates on macOS, so settle-measure: hiding lands on the
		// leading edge, and the restore on exit waits for the final geometry.
		const handleFullscreenChange = () => scheduleSettleMeasure();
		window.addEventListener("resize", handle);
		window.addEventListener("scroll", scheduleScrollMeasure, true);
		document.addEventListener("fullscreenchange", handleFullscreenChange);
		return () => {
			window.removeEventListener("resize", handle);
			window.removeEventListener("scroll", scheduleScrollMeasure, true);
			document.removeEventListener("fullscreenchange", handleFullscreenChange);
			observerRef.current?.disconnect();
			cancelScheduledMeasure();
			if (settleTimerRef.current !== null) window.clearTimeout(settleTimerRef.current);
		};
	}, [cancelScheduledMeasure, scheduleMeasure, scheduleScrollMeasure, scheduleSettleMeasure]);

	const withView = useCallback(async (fn: (id: string) => Promise<BrowserNavState | void>) => {
		const id = viewIdRef.current;
		if (!id) return;
		try {
			const next = await fn(id);
			if (next) setNavState(next);
		} catch {
			// navigation errors are handled by the did-fail-load event channel
		}
	}, []);

	const setAnnotationMode = useCallback(
		async (enabled: boolean) => {
			const id = viewIdRef.current;
			if (!id || !hasNativeBrowser) {
				setAnnotationModeState(false);
				return;
			}
			const styles = getComputedStyle(document.documentElement);
			await window.ao!.browser.setAnnotationMode({
				viewId: id,
				enabled,
				theme: {
					background: styles.getPropertyValue("--background").trim(),
					foreground: styles.getPropertyValue("--foreground").trim(),
					muted: styles.getPropertyValue("--muted").trim(),
					mutedForeground: styles.getPropertyValue("--muted-foreground").trim(),
					border: styles.getPropertyValue("--border").trim(),
					accent: styles.getPropertyValue("--primary").trim(),
					accentForeground: styles.getPropertyValue("--primary-foreground").trim(),
					destructive: styles.getPropertyValue("--destructive").trim(),
				},
				// The native dictation helper runs on macOS only.
				dictation: isMacPlatform(),
			});
			setAnnotationModeState(enabled);
		},
		[hasNativeBrowser],
	);

	const annotationAction = useCallback(
		async (action: BrowserAnnotationActionInput["action"]) => {
			const id = viewIdRef.current;
			if (!id || !hasNativeBrowser) return;
			await window.ao!.browser.annotationAction({ viewId: id, action });
		},
		[hasNativeBrowser],
	);

	const selectTabInternal = useCallback(
		async (tabId: string, cancelPending: boolean) => {
			const viewId = viewIdRef.current;
			if (!viewId || !hasNativeBrowser) return;
			if (cancelPending) cancelPendingOpenLinks();
			try {
				const state = await window.ao!.browser.selectTab({ viewId, tabId });
				if (viewIdRef.current === state.viewId) {
					tabsStateRef.current = state;
					setTabsState(state);
				}
			} catch {
				// The native view may already have switched before automation
				// synchronization fails. Read the actual selection back instead of
				// showing a misleading switch-failure notice in the toolbar.
				const state = await window.ao!.browser.getTabs(viewId).catch(() => undefined);
				if (state && viewIdRef.current === state.viewId) {
					tabsStateRef.current = state;
					setTabsState(state);
				}
			}
		},
		[cancelPendingOpenLinks, hasNativeBrowser],
	);

	const selectTab = useCallback((tabId: string) => selectTabInternal(tabId, true), [selectTabInternal]);

	const closeTab = useCallback(
		async (tabId: string) => {
			const viewId = viewIdRef.current;
			if (!viewId || !hasNativeBrowser) return;
			// Read from the ref, not the tabsState closure, so this callback's
			// identity stays stable across tab updates instead of churning on
			// every nav/title-update/loading-state push (it cascades into
			// handleCloseTab in BrowserPanel.tsx otherwise).
			const closing = tabsStateRef.current.tabs.find((tab) => tab.id === tabId);
			try {
				const state = await window.ao!.browser.closeTab({ viewId, tabId });
				if (viewIdRef.current !== state.viewId) return;
				setTabsState(state);
				// Only remember it once the main process confirms it's actually gone —
				// closeTab can silently no-op (the tab stays in state.tabs), and
				// recording it as "closed" anyway would show it in Recently Closed
				// while it's still sitting right there in the live tab list. Only real,
				// distinguishable tabs are worth keeping — a blank tab has nothing to
				// reopen.
				// An agent tab's page lives on the remote host, so it is not the person's to reopen.
				const stillOpen = state.tabs.some((tab) => tab.id === tabId);
				if (closing && !stillOpen && !closing.remote && !isBlankTabUrl(closing.url)) {
					const { id, title, url, favicon } = closing;
					updateClosedTabs((current) => [{ id, title, url, favicon }, ...current.filter((t) => t.id !== id)].slice(0, MAX_CLOSED_TABS));
				}
			} catch {
				showTabNotice("Couldn't close that tab");
				// The main process can mutate its own tab state before reporting a
				// close as failed (e.g. the automation runtime's own closeTarget
				// callback already removed the tab, then the overall command still
				// reports failure) — resync instead of leaving this tab's row
				// showing in the rail after it's genuinely gone, which just
				// re-fails identically on every retry.
				window.ao?.browser
					.getTabs(viewId)
					.then((state) => {
						if (viewIdRef.current === state.viewId) setTabsState(state);
					})
					.catch(() => undefined);
			}
		},
		[hasNativeBrowser, showTabNotice, updateClosedTabs],
	);

	const muteTab = useCallback(
		async (tabId: string, muted: boolean) => {
			const viewId = viewIdRef.current;
			if (!viewId || !hasNativeBrowser) return;
			try {
				const state = await window.ao!.browser.muteTab({ viewId, tabId, muted });
				if (viewIdRef.current === state.viewId) setTabsState(state);
			} catch {
				// Mute is a toggle, so a stale push is self-correcting on the next
				// click; resync quietly rather than showing a failure notice.
				const state = await window.ao!.browser.getTabs(viewId).catch(() => undefined);
				if (state && viewIdRef.current === state.viewId) setTabsState(state);
			}
		},
		[hasNativeBrowser],
	);

	const openTabInternal = useCallback(
		async (url?: string, preview?: boolean) => {
			if (!hasNativeBrowser || transientClosedRef.current) return;
			let viewId = viewIdRef.current;
			if (!viewId) {
				const ensured = await window.ao!.browser.ensure(sessionId, false);
				if (transientClosedRef.current) {
					window.ao?.browser.destroy(ensured.viewId);
					return;
				}
				viewId = ensured.viewId;
				viewIdRef.current = viewId;
				setViewId(viewId);
				setNavState(ensured);
			}
			const state = await window.ao!.browser.openTab({ viewId, url, ...(preview ? { preview } : {}) });
			if (viewIdRef.current === state.viewId) {
				tabsStateRef.current = state;
				setTabsState(state);
			}
		},
		[hasNativeBrowser, sessionId],
	);
	const openTab = useCallback(
		async (url?: string, preview?: boolean) => {
			openingLinkTokenRef.current += 1;
			setOpeningLink(null);
			return openTabInternal(url, preview);
		},
		[openTabInternal],
	);
	const openLink = useCallback(
		async (url: string) => {
			if (!hasNativeBrowser || transientClosedRef.current) return;
			const hasMatchingCachedTab =
				tabsStateRef.current.tabs.some((tab) => tabMatchesUrl(tab, url)) ||
				Boolean(claimedBlankTabRef.current && sameBrowserURL(claimedBlankTabRef.current.url, url));
			const token = ++openingLinkTokenRef.current;
			const cancelGeneration = openLinkCancelGenerationRef.current;
			const isCancelled = () =>
				transientClosedRef.current ||
				lifecycleRef.current.sessionId !== sessionId ||
				openLinkCancelGenerationRef.current !== cancelGeneration;
			if (!hasMatchingCachedTab) setOpeningLink({ token, url, dispatched: false });
			try {
				let id = viewIdRef.current;
				if (!id) {
					const ensured = await window.ao!.browser.ensure(sessionId, false);
					if (transientClosedRef.current) {
						window.ao?.browser.destroy(ensured.viewId);
						return;
					}
					if (isCancelled()) return;
					id = ensured.viewId;
					viewIdRef.current = id;
					setViewId(id);
					setNavState(ensured);
				}
				const tabsBeforeLookup = tabsStateRef.current;
				let tabs = tabsBeforeLookup.tabs;
				let refreshedTabs: BrowserTabsState | undefined;
				// The native tab host is authoritative. The renderer cache can lag after
				// navigation/title updates, so refresh it before deciding whether this URL
				// already has a tab and should be selected instead of duplicated.
				try {
					refreshedTabs = await window.ao!.browser.getTabs(id);
					tabs = refreshedTabs.tabs;
				} catch {
					// Keep the last known tabs as a fallback if the native host is briefly
					// unavailable; opening the link remains better than dropping the click.
				}
				if (isCancelled() || viewIdRef.current !== id) return;
				const tabsChangedDuringLookup = tabsStateRef.current !== tabsBeforeLookup;
				if (refreshedTabs && !tabsChangedDuringLookup) {
					tabsStateRef.current = refreshedTabs;
					setTabsState(refreshedTabs);
				}
				const currentTabs = tabsChangedDuringLookup ? tabsStateRef.current.tabs : tabs;
				// A link is the person's: it never selects or loads into an agent tab.
				const existingTab = currentTabs.find((tab) => tabMatchesUrl(tab, url));
				if (existingTab) {
					await selectTabInternal(existingTab.id, false);
					return;
				}
				const claimedBlankTab = claimedBlankTabRef.current;
				if (
					claimedBlankTab &&
					sameBrowserURL(claimedBlankTab.url, url) &&
					currentTabs.some((tab) => tab.id === claimedBlankTab.tabId && !tab.remote)
				) {
					await selectTabInternal(claimedBlankTab.tabId, false);
					return;
				}
				const activeTab = currentTabs.find((tab) => tab.active);
				if (isIdleBlankTab(activeTab) && claimedBlankTabRef.current?.tabId !== activeTab!.id) {
					const claim = { tabId: activeTab!.id, url };
					claimedBlankTabRef.current = claim;
					setOpeningLink((current) =>
						current?.token === token ? { ...current, dispatched: true, tabId: activeTab!.id } : current,
					);
					try {
						const state = await window.ao!.browser.navigate({ viewId: id, url });
						if (isBlankTabUrl(state.url) && claimedBlankTabRef.current === claim) {
							claimedBlankTabRef.current = null;
						}
						if (viewIdRef.current === state.viewId) setNavState(state);
					} catch (error) {
						if (claimedBlankTabRef.current === claim) {
							claimedBlankTabRef.current = null;
						}
						throw error;
					}
					return;
				}
				setOpeningLink((current) => (current?.token === token ? { ...current, dispatched: true } : current));
				await openTabInternal(url);
			} finally {
				setOpeningLink((current) => (current?.token === token ? null : current));
			}
		},
		[hasNativeBrowser, openTabInternal, selectTabInternal, sessionId],
	);

	const reopenClosedTab = useCallback(
		async (tabId?: string) => {
			const current = closedTabsBySession.get(sessionId) ?? [];
			const entry = tabId ? current.find((tab) => tab.id === tabId) : current[0];
			if (!entry) return;
			updateClosedTabs((tabs) => tabs.filter((tab) => tab.id !== entry.id));
			try {
				await openTab(entry.url);
			} catch {
				// Restore the entry instead of losing it when tab creation fails.
				updateClosedTabs((tabs) => [entry, ...tabs.filter((tab) => tab.id !== entry.id)].slice(0, MAX_CLOSED_TABS));
				showTabNotice("Couldn't reopen that tab");
			}
		},
		[openTab, sessionId, showTabNotice, updateClosedTabs],
	);

	const runDevtools = useCallback(
		async (operation: "open" | "close" | "setPlacement", placement?: BrowserDevToolsPlacement) => {
			const id = viewIdRef.current;
			if (!id || !hasNativeBrowser) return;
			try {
				const next = await window.ao!.browser.devtools({
					viewId: id,
					operation,
					placement,
				});
				if (viewIdRef.current === next.viewId) setDevtoolsState(next);
			} catch {
				// The main process reports the unavailable state through the normal
				// browser lifecycle; a failed optional DevTools action should not
				// become an unhandled renderer rejection.
			}
		},
		[hasNativeBrowser],
	);

	useEffect(() => {
		const handleDone = (payload: BrowserAnnotationSubmitPayload | BrowserAnnotationCancelPayload) => {
			if (payload.viewId !== viewIdRef.current) return;
			setAnnotationModeState(false);
		};
		const offSubmit = window.ao?.browser.onAnnotationSubmit(handleDone);
		const offCancel = window.ao?.browser.onAnnotationCancel(handleDone);
		return () => {
			offSubmit?.();
			offCancel?.();
		};
	}, []);

	useEffect(() => {
		const offState = window.ao?.browser.onAnnotationState((payload) => {
			if (payload.viewId !== viewIdRef.current) return;
			setAnnotationState({
				count: payload.count,
				screenshotCount: payload.screenshotCount,
				hasDraft: payload.hasDraft,
			});
		});
		return () => offState?.();
	}, []);

	useEffect(() => {
		if (navState.url || !annotationModeRef.current) return;
		void setAnnotationMode(false);
	}, [navState.url, setAnnotationMode]);

	const navigate = useCallback(
		(url: string, preview?: boolean) => {
			if (!hasNativeBrowser) {
				const normalized = url.trim();
				setNavState((current) => ({
					...current,
					url: normalized,
					title: normalized ? "Orchestrator preview" : "",
					isLoading: false,
				}));
				return Promise.resolve();
			}
			const trimmed = url.trim();
			const token = trimmed ? ++openingLinkTokenRef.current : 0;
			const tabId = tabsStateRef.current.activeTabId || undefined;
			if (token) setOpeningLink({ token, url: trimmed, dispatched: true, tabId });
			return withView((id) => window.ao!.browser.navigate({ viewId: id, url, ...(preview ? { preview } : {}) })).finally(() => {
				if (token) setOpeningLink((current) => (current?.token === token ? null : current));
			});
		},
		[hasNativeBrowser, withView],
	);

	// A Cloud session's localhost is its sandbox's, not this computer's. An
	// address typed for it loads in the agent's browser tab, which drives the
	// sandbox's Chromium; with that browser not up yet it opens here, and says so.
	const cloudSession = Boolean(cloudAgentBrowser) && !sessionEnded;
	const navigateFromAddress = useCallback(
		async (url: string) => {
			if (!hasNativeBrowser) return navigate(url);
			const id = viewIdRef.current;
			if (sessionEnded) {
				if (!id) return navigate(url);
				const expectedActiveTabId = tabsStateRef.current.activeTabId;
				const tabs = (await window.ao!.browser.getTabs(id).catch(() => null))?.tabs;
				if (viewIdRef.current !== id) return;
				if (expectedActiveTabId && tabsStateRef.current.activeTabId !== expectedActiveTabId) return;
				const activeTab = tabs?.find((tab) => tab.active);
				if (expectedActiveTabId && activeTab && activeTab.id !== expectedActiveTabId) return;
				if (activeTab?.remote) return openTab(url);
				return navigate(url);
			}
			if (!cloudSession || !hostLoopbackUrl(url)) return navigate(url);
			if (!id) return navigate(url);
			const expectedActiveTabId = tabsStateRef.current.activeTabId;
			const tabs = (await window.ao!.browser.getTabs(id).catch(() => null))?.tabs;
			if (viewIdRef.current !== id) return;
			if (expectedActiveTabId && tabsStateRef.current.activeTabId !== expectedActiveTabId) return;
			const activeTab = tabs?.find((tab) => tab.active);
			if (expectedActiveTabId && activeTab && activeTab.id !== expectedActiveTabId) return;
			if (activeTab?.remote) return navigate(url);
			const agentTab = tabs?.find((tab) => tab.remote);
			if (agentTab) {
				await selectTab(agentTab.id);
				if (viewIdRef.current !== id) return;
				return navigate(url);
			}
			showTabNotice(appI18n.t("browser.localhostOnThisComputer"));
			return navigate(url);
		},
		[cloudSession, hasNativeBrowser, navigate, openTab, selectTab, sessionEnded, showTabNotice],
	);

	// A preview never lands in an agent tab: it goes to the person's preview
	// tab (one on its origin or another preview's), else to a new tab.
	const showPreview = useCallback(
		async (url: string) => {
			const id = viewIdRef.current;
			const tabs = hasNativeBrowser && id ? (await window.ao!.browser.getTabs(id).catch(() => null))?.tabs : undefined;
			if (!tabs?.find((tab) => tab.active)?.remote) return navigate(url, true);
			const own = tabs.find((tab) => !tab.remote && (sameBrowserOrigin(tab.url, url) || tab.preview));
			if (!own) return openTab(url, true);
			await selectTab(own.id);
			return navigate(url, true);
		},
		[hasNativeBrowser, navigate, openTab, selectTab],
	);

	// A remote or cloud session's agent browser (the host's or sandbox's
	// Chromium its agent drives, streamed) is part of the session's surface:
	// main shows it as one tab per agent page. It is derived from the host
	// whenever the view is built or the host reconnects, not remembered: a
	// reopened window brings it back. A host with no agent browser to show yet
	// (starting, asleep, redeploying, not set up, or an agent that has not
	// used it) is asked again, backing off, for as long as the view stays.
	useEffect(() => {
		const agentBrowserUrl = origin
			? () => aoBridge.remotes.agentBrowserUrl(origin.hostId, origin.sessionId)
			: cloudAgentBrowser
				? () => aoBridge.cloudCp.agentBrowserUrl(cloudAgentBrowser.baseUrl, cloudAgentBrowser.orgId, cloudAgentBrowser.sessionId)
				: undefined;
		if (!hasNativeBrowser || !agentBrowserUrl || !viewId || viewIdRef.current !== viewId) return;
		if (sessionEnded) {
			void window.ao?.browser
				.detachAgentTabs?.(viewId)
				.then((tabs) => {
					if (tabs && viewIdRef.current === tabs.viewId) setTabsState(tabs);
				})
				.catch(() => undefined);
			return;
		}
		let cancelled = false;
		let retry = 0;
		// ponytail: polls every 15 s at most while nothing shows; main could
		// instead say when the agent browser comes up.
		const again = (attempt: number) => {
			if (!cancelled) retry = window.setTimeout(() => ask(attempt + 1), Math.min(2_000 * 2 ** attempt, 15_000));
		};
		const ask = (attempt: number) => {
			void agentBrowserUrl().then(async (url) => {
				if (cancelled || viewIdRef.current !== viewId) return;
				if (!url) return again(attempt);
				const state = await window.ao!.browser.openTab({ viewId, url });
				if (viewIdRef.current === viewId) setTabsState(state);
			}).catch((error) => {
				if (attempt === 0) console.warn("Unable to open the agent browser", error);
				again(attempt);
			});
		};
		ask(0);
		return () => {
			cancelled = true;
			window.clearTimeout(retry);
		};
	}, [hasNativeBrowser, origin?.hostId, origin?.sessionId, origin?.proxyBase, cloudAgentBrowser?.baseUrl, cloudAgentBrowser?.orgId, cloudAgentBrowser?.sessionId, sessionEnded, viewId]);

	const clear = useCallback(() => {
		claimedBlankTabRef.current = null;
		if (!hasNativeBrowser) {
			setNavState((current) => ({
				...current,
				url: "",
				title: "",
				isLoading: false,
			}));
			return Promise.resolve();
		}
		return withView((id) => window.ao!.browser.clear(id));
	}, [hasNativeBrowser, withView]);

	const findInPage = useCallback(
		(query: string, forward: boolean, newSession: boolean) => {
			if (!hasNativeBrowser) {
				setFindState((current) => ({ ...current, query, activeMatchOrdinal: 0, matches: 0, finalUpdate: true }));
				return Promise.resolve();
			}
			return withView(async (id) => {
				const state = await window.ao!.browser.findInPage({ viewId: id, query, forward, newSession });
				if (viewIdRef.current === state.viewId) setFindState(state);
			});
		},
		[hasNativeBrowser, withView],
	);

	const stopFindInPage = useCallback(
		(focusPage = false) => {
			if (!hasNativeBrowser) {
				setFindState(EMPTY_FIND_STATE);
				return Promise.resolve();
			}
			return withView(async (id) => {
				const state = await window.ao!.browser.stopFindInPage({ viewId: id, focusPage });
				if (viewIdRef.current === state.viewId) setFindState(state);
			});
		},
		[hasNativeBrowser, withView],
	);

	// Clearing or terminating a remote preview must also retire its viewer-only
	// origin, even when the native browser view has already been destroyed.
	useEffect(() => {
		if (!origin || (!previewUnavailable && previewUrl?.trim())) return;
		void aoBridge.remotes.previewUrl(origin.hostId, origin.sessionId, "").catch(() => {
			// A disconnected proxy is already closed, so there is nothing to revoke.
		});
		return undefined;
	}, [origin?.hostId, origin?.sessionId, origin?.proxyBase, previewUnavailable, previewUrl]);

	// Drive the view from the daemon-set preview target. Current daemons key
	// this on previewRevision (bumped on every `ao preview` call); older daemons
	// did not send it, so fall back to URL changes for compatibility.
	useEffect(() => {
		// During a session switch React still renders once with the prior
		// viewId state, while the cleanup has already cleared viewIdRef. Do not
		// consume the new session's preview revision against that stale view.
		if (!viewId || viewIdRef.current !== viewId || previewUnavailable) return;
		if (lifecycleSync.sessionId !== sessionId || lifecycleSync.sessionEnded !== Boolean(sessionEnded)) return;
		const target = previewUrl?.trim() ?? "";
		const source = origin ? `${origin.hostId}:${origin.sessionId}:${origin.proxyBase}` : "local";
		const revision = typeof previewRevision === "number" ? previewRevision : null;
		const previous = previewTriggerRef.current;
		// Reassert once after daemon teardown, but preserve manual navigation when
		// revisiting an already-ended artifact session.
		const sameLifecycle = previous?.sessionEnded === Boolean(sessionEnded);
		if (sameLifecycle && previous?.revision === revision && previous.target === target && previous.origin === source) return;
		if (sameLifecycle && revision !== null && previous?.revision === revision && previous.origin === source) return;
		const consumed: PreviewTrigger = { revision, target, origin: source, sessionEnded: Boolean(sessionEnded) };
		previewTriggerRef.current = consumed;
		if (hasNativeBrowser) consumedPreviewTriggers.set(sessionId, consumed);
		if (target) {
			let cancelled = false;
			const resolved = origin
				? aoBridge.remotes.previewUrl(origin.hostId, origin.sessionId, target)
				: Promise.resolve(target);
			void resolved.then((url) => {
				return cancelled ? undefined : showPreview(url);
			}).catch((error) => console.warn("Unable to open browser preview", error));
			return () => { cancelled = true; };
		} else if ((revision !== null && revision > 0) || previous?.target) {
			void clear();
		}
		return undefined;
	}, [clear, hasNativeBrowser, lifecycleSync.sessionEnded, lifecycleSync.sessionId, origin?.hostId, origin?.sessionId, origin?.proxyBase, previewRevision, previewUnavailable, previewUrl, sessionEnded, sessionId, showPreview, viewId, viewInstanceId]);

	const destroy = useCallback(() => {
		const id = viewIdRef.current;
		if (!id) return;
		if (annotationModeRef.current) {
			void window.ao?.browser.setAnnotationMode({ viewId: id, enabled: false });
			setAnnotationModeState(false);
		}
		sendHiddenBounds(id);
		window.ao?.browser.destroy(id);
		viewIdRef.current = "";
		viewInstanceIdRef.current = undefined;
		setViewId("");
		setViewInstanceId(undefined);
		setNavState(EMPTY_NAV_STATE);
		setTabsState(EMPTY_TABS_STATE);
		setFindState(EMPTY_FIND_STATE);
		setClosedTabs([]);
		cancelPendingOpenLinks();
	}, [cancelPendingOpenLinks, sendHiddenBounds]);

	// Hook state survives a `sessionId` prop change until the reset effect above
	// commits. Keep navigation, tab, and activity state hidden during that
	// intervening render so consumers can never interpret the departed session's
	// state as belonging to the destination session.
	const stateBelongsToSession = stateSessionId === sessionId;
	// That render may still show the destination's own cached page, which is
	// already on screen, so the panel stays transparent over it.
	const switchingTo = !stateBelongsToSession && hasNativeBrowser ? nativeViewBySession.get(sessionId) : undefined;

	const modelViewId = stateBelongsToSession ? viewId : (switchingTo?.viewId ?? "");
	const baseNavState = stateBelongsToSession ? navState : (switchingTo?.navState ?? EMPTY_NAV_STATE);
	const modelNavState = useMemo<BrowserNavState>(() => {
		const pending = stateBelongsToSession ? openingLink : null;
		if (
			!pending ||
			baseNavState.isLoading ||
			(pending.tabId && tabsState.activeTabId && tabsState.activeTabId !== pending.tabId)
		) {
			return baseNavState;
		}
		return {
			...baseNavState,
			isLoading: true,
			...(!baseNavState.url ? { pendingUrl: pending.url } : {}),
		};
	}, [baseNavState, openingLink, stateBelongsToSession, tabsState.activeTabId]);
	const modelFindState = stateBelongsToSession ? findState : EMPTY_FIND_STATE;
	const modelFindOpenRequest = stateBelongsToSession ? findOpenRequest : 0;
	const modelTabs = stateBelongsToSession ? tabs : (switchingTo?.tabsState.tabs ?? EMPTY_TABS);
	const modelActiveTabId = stateBelongsToSession ? tabsState.activeTabId : (switchingTo?.tabsState.activeTabId ?? "");
	const modelTabNotice = stateBelongsToSession ? tabNotice : "";
	const modelClosedTabs = stateBelongsToSession ? closedTabs : EMPTY_CLOSED_TABS;
	const modelDevtoolsState = stateBelongsToSession ? devtoolsState : EMPTY_DEVTOOLS_STATE;
	const modelProfileState = stateBelongsToSession ? profileState : EMPTY_PROFILE_STATE;
	const modelAgentBrowserActive = stateBelongsToSession && agentBrowserActive;
	const modelAgentBrowserActivity = stateBelongsToSession ? agentBrowserActivity : null;
	const goBack = useCallback(() => (hasNativeBrowser ? withView((id) => window.ao!.browser.goBack(id)) : Promise.resolve()), [hasNativeBrowser, withView]);
	const goForward = useCallback(() => (hasNativeBrowser ? withView((id) => window.ao!.browser.goForward(id)) : Promise.resolve()), [hasNativeBrowser, withView]);
	const reload = useCallback(() => (hasNativeBrowser ? withView((id) => window.ao!.browser.reload(id)) : Promise.resolve()), [hasNativeBrowser, withView]);
	const stop = useCallback(() => {
		cancelPendingOpenLinks();
		return hasNativeBrowser ? withView((id) => window.ao!.browser.stop(id)) : Promise.resolve();
	}, [cancelPendingOpenLinks, hasNativeBrowser, withView]);
	const openDevTools = useCallback(() => runDevtools("open"), [runDevtools]);
	const closeDevTools = useCallback(() => runDevtools("close"), [runDevtools]);
	const setDevToolsPlacement = useCallback((placement: BrowserDevToolsPlacement) => runDevtools("setPlacement", placement), [runDevtools]);

	// One object per distinct state, so the panel and other consumers skip
	// renders their parent makes for unrelated reasons (a session switch renders
	// SessionView several times while this state settles once).
	return useMemo<BrowserViewModel>(
		() => ({
			viewId: modelViewId,
			navState: modelNavState,
			slotRef,
			navigate,
			navigateFromAddress,
			goBack,
			goForward,
			reload,
			stop,
			findState: modelFindState,
			findOpenRequest: modelFindOpenRequest,
			findInPage,
			stopFindInPage,
			tabs: modelTabs,
			activeTabId: modelActiveTabId,
			tabNotice: modelTabNotice,
			selectTab,
			closeTab,
			muteTab,
			openTab,
			openLink,
			reorderTabs,
			closedTabs: modelClosedTabs,
			reopenClosedTab,
			devtoolsState: modelDevtoolsState,
			profileState: modelProfileState,
			openDevTools,
			closeDevTools,
			setDevToolsPlacement,
			agentBrowserActive: modelAgentBrowserActive,
			agentBrowserActivity: modelAgentBrowserActivity,
			destroy,
			annotationMode,
			annotationState,
			setAnnotationMode,
			annotationAction,
		}),
		[
			modelViewId, modelNavState, slotRef, navigate, navigateFromAddress, goBack, goForward, reload, stop, modelFindState,
			modelFindOpenRequest, findInPage, stopFindInPage, modelTabs, modelActiveTabId, modelTabNotice, selectTab,
			closeTab, muteTab, openTab, openLink, reorderTabs, modelClosedTabs, reopenClosedTab, modelDevtoolsState,
			modelProfileState, openDevTools, closeDevTools, setDevToolsPlacement, modelAgentBrowserActive,
			modelAgentBrowserActivity, destroy, annotationMode, annotationState, setAnnotationMode, annotationAction,
		],
	);
}
