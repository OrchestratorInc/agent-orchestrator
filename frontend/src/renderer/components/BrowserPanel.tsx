import { sessionPreviewUnavailable } from "../lib/artifact-preview";
import { BrowserIcon } from "./icons";
import { BrowserSiteBlockRow, continueLabel, useUserBrowser } from "./BrowserContinueElsewhere";
import { BrowserImportStart, CloudSigninsStart, noteCloudSignins } from "./BrowserImportStart";
import { RutoIllustration } from "./illustrations/RutoIllustration";
import { canOpenInUserBrowser } from "../../shared/browser-site-block";
import {
	memo,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useMemo,
	useRef,
	useState,
	type FocusEvent,
	type FormEvent,
	type KeyboardEvent,
	type ReactElement,
} from "react";
import { createPortal } from "react-dom";
import { useDocumentFlag } from "../hooks/useElementFlag";
import { useTranslation } from "react-i18next";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
	DndContext,
	DragOverlay,
	KeyboardSensor,
	PointerSensor,
	closestCenter,
	useSensor,
	useSensors,
	type DragEndEvent,
	type Modifier,
} from "@dnd-kit/core";
import {
	SortableContext,
	horizontalListSortingStrategy,
	sortableKeyboardCoordinates,
	useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
	ArrowLeft,
	ArrowRight,
	Bug,
	Camera,
	Check,
	ChevronDown,
	ChevronRight,
	ChevronUp,
	CircleMinus,
	Cloud,
	Cookie,
	Copy,
	Download,
	Eye,
	ExternalLink,
	History,
	Loader2,
	Maximize2,
	Minimize2,
	RotateCcw,
	Search,
	Monitor,
	MoreVertical,
	MousePointer2,
	Plus,
	RefreshCw,
	Settings2,
	Smartphone,
	Tablet,
	Trash2,
	UserRound,
	VolumeOff,
	VolumeOn,
	X,
} from "@/components/app-icons";
import { apiErrorMessage } from "../lib/api-client";
import { clientForSessionHost } from "../lib/host-clients";
import { useBrowserView, type BrowserViewModel } from "../hooks/useBrowserView";
import { useBrowserRuntimeState } from "../hooks/useBrowserRuntimeState";
import { useLendHosts } from "../hooks/useLendHosts";
import { useCloudCp } from "../hooks/useCloudCp";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTabScrollEdges } from "../hooks/useTabScrollEdges";
import { formatBrowserAnnotationMessage, type BrowserAnnotationSubmitPayload } from "../../shared/browser-annotations";
import type { BrowserProfile } from "../../shared/browser-profiles";
import { sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { Button } from "./ui/button";
import { ConfirmDialog } from "./ConfirmDialog";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSwitchItem,
	DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { SETTINGS_MENU_ROW, SETTINGS_MENU_SURFACE } from "./settings/SettingsMenuTrigger";
import { Input } from "./ui/input";
import { Pressable } from "./ui/pressable";
import { TabCloseButton, TerminalTabFrame, terminalTabActionClassName } from "./TerminalTabFrame";
import { Popover, PopoverAnchor, PopoverContent } from "./ui/popover";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { cn } from "../lib/utils";
import { useUiStore } from "../stores/ui-store";
import { appI18n, type MessageKey } from "../i18n";
import { browserTabLabel } from "../lib/browser-tab-label";
import { reorderBrowserTabs } from "../lib/browser-tab-order";
import { handleTabListKeyDown } from "../lib/terminal-tabs";
import { useBrowserDownloads } from "../hooks/useBrowserDownloads";
import { BrowserDownloadsList } from "./BrowserDownloadsList";
import { isWebLink, openLinkInSystemBrowser } from "../lib/external-link-policy";
import { aoBridge } from "../lib/bridge";
import { bridgeErrorMessage, CloudSigninsDialog, type CloudSigninsSent } from "./CloudSigninsDialog";
import { uiUsage } from "../lib/ui-usage-telemetry";
import { hostLoopbackUrl, isHostLocalWebLink } from "../lib/loopback";
import { EASE_OUT, MOTION_S } from "@/lib/motion";

// One-click viewport width presets for responsive testing — height is shown
// for reference but not enforced (only width drives CSS breakpoints, and
// this is a docked panel of limited, variable height, not a device
// emulator). No "Desktop" entry: the panel is already viewed on desktop, so
// that preset was always a no-op. "Custom" covers anything these named
// devices don't — you're never stuck with only this list.
//
// Matches Chrome DevTools' own "Standard" device list (front_end/models/
// emulation/EmulatedDevices.ts) so anyone already familiar with that list
// finds the same names here. Dimensions are each device's portrait/vertical
// mode from that source; Nest Hub/Max are fixed-landscape smart displays, so
// their one orientation is used directly. iPad Air and Nest Hub have since
// been dropped from Chrome's own current list but are kept here since
// they're still common, well-known breakpoints worth testing against.
const DEVICE_PRESETS: { id: string; label: string; width: number; height: number; category: "phone" | "tablet" }[] = [
	{ id: "iphone-se", label: "iPhone SE", width: 375, height: 667, category: "phone" },
	{ id: "iphone-xr", label: "iPhone XR", width: 414, height: 896, category: "phone" },
	{ id: "iphone-12-pro", label: "iPhone 12 Pro", width: 390, height: 844, category: "phone" },
	{ id: "iphone-14-pro-max", label: "iPhone 14 Pro Max", width: 430, height: 932, category: "phone" },
	{ id: "iphone-15-pro-max", label: "iPhone 15 Pro Max", width: 430, height: 932, category: "phone" },
	{ id: "iphone-16-pro-max", label: "iPhone 16 Pro Max", width: 440, height: 956, category: "phone" },
	{ id: "pixel-7", label: "Pixel 7", width: 412, height: 915, category: "phone" },
	{ id: "pixel-8", label: "Pixel 8", width: 412, height: 915, category: "phone" },
	{ id: "pixel-9", label: "Pixel 9", width: 412, height: 924, category: "phone" },
	{ id: "pixel-10", label: "Pixel 10", width: 412, height: 924, category: "phone" },
	{ id: "galaxy-s8-plus", label: "Samsung Galaxy S8+", width: 360, height: 740, category: "phone" },
	{ id: "galaxy-s20-ultra", label: "Samsung Galaxy S20 Ultra", width: 412, height: 915, category: "phone" },
	{ id: "galaxy-a51-71", label: "Samsung Galaxy A51/71", width: 412, height: 914, category: "phone" },
	{ id: "ipad-mini", label: "iPad Mini", width: 768, height: 1024, category: "tablet" },
	{ id: "ipad-air", label: "iPad Air", width: 820, height: 1180, category: "tablet" },
	{ id: "ipad-pro", label: "iPad Pro", width: 1032, height: 1376, category: "tablet" },
	{ id: "surface-pro-7", label: "Surface Pro 7", width: 912, height: 1368, category: "tablet" },
	{ id: "surface-duo", label: "Surface Duo", width: 540, height: 720, category: "phone" },
	{ id: "galaxy-z-fold-5", label: "Galaxy Z Fold 5", width: 344, height: 882, category: "phone" },
	{ id: "zenbook-fold", label: "Asus Zenbook Fold", width: 853, height: 1280, category: "tablet" },
	{ id: "nest-hub", label: "Nest Hub", width: 1024, height: 600, category: "tablet" },
	{ id: "nest-hub-max", label: "Nest Hub Max", width: 1280, height: 800, category: "tablet" },
];
const CUSTOM_DEVICE_PRESET_ID = "custom";
const MAX_HISTORY_SUGGESTIONS = 4;
const MIN_DEVICE_FRAME_WIDTH = 240;
const MAX_DEVICE_FRAME_WIDTH = 2560;

export const restrictBrowserTopTabDragToTabStrip: Modifier = ({
	activeNodeRect,
	containerNodeRect,
	transform,
}) => {
	if (!activeNodeRect || !containerNodeRect) return { ...transform, y: 0 };
	const minX = containerNodeRect.left - activeNodeRect.left;
	const maxX = containerNodeRect.right - activeNodeRect.right;
	return {
		...transform,
		x: Math.min(maxX, Math.max(minX, transform.x)),
		y: 0,
	};
};
const browserTopTabDragModifiers = [restrictBrowserTopTabDragToTabStrip];

function clampDeviceFrameWidth(width: number): number | undefined {
	if (!Number.isFinite(width)) return undefined;
	return Math.min(MAX_DEVICE_FRAME_WIDTH, Math.max(MIN_DEVICE_FRAME_WIDTH, Math.round(width)));
}

type BrowserPanelProps = {
	session?: WorkspaceSession;
	active: boolean;
	poppedOut: boolean;
	/** Maximize and back; without it (a page with no centre to fill) there is no button. */
	onTogglePopOut?: (next: boolean) => void;
	topbarHost?: HTMLElement | null;
	/** True when browser tabs are hosted in the modular right-sidebar tab strip instead of inside this panel. */
	externalTabs?: boolean;
	/** Monotonic counter incremented when the host opens a new browser tab and wants focus in the URL bar. */
	focusUrlRequest?: number;
	/** True while an optimistically opened browser tab is waiting for the main process to finish creating it. */
	pendingNewTab?: boolean;
};

type AnnotationStatus = "idle" | "picking" | "queued" | "sending" | "sent" | "error";

export type BrowserAnnotationQueueModel = {
	status: AnnotationStatus;
	error: string;
	queuedCount: number;
	beginPicking: () => void;
	cancelPicking: () => void;
	enqueue: (payload: BrowserAnnotationSubmitPayload) => void;
	failPicking: (message: string) => void;
	retryQueued: () => void;
};

export function useBrowserAnnotationQueue({
	sessionId,
	hostId,
	sourcePreviewUrl,
	navUrl,
}: {
	sessionId?: string;
	hostId?: string;
	sourcePreviewUrl?: string;
	navUrl?: string;
}): BrowserAnnotationQueueModel {
	const [state, setState] = useState<{ status: AnnotationStatus; error: string; queuedCount: number }>({
		status: "idle",
		error: "",
		queuedCount: 0,
	});
	const annotationQueueRef = useRef<BrowserAnnotationSubmitPayload[]>([]);
	const stagedScreenshotPathsRef = useRef(new Map<BrowserAnnotationSubmitPayload, string[]>());
	const annotationSendingRef = useRef(false);
	const sessionIdRef = useRef(sessionId ?? "");
	const hostIdRef = useRef(hostId);
	const sourcePreviewUrlRef = useRef(sourcePreviewUrl);
	const generationRef = useRef(0);
	const sentTimerRef = useRef<number | null>(null);

	const resetQueue = useCallback(() => {
		generationRef.current += 1;
		if (sentTimerRef.current !== null) window.clearTimeout(sentTimerRef.current);
		sentTimerRef.current = null;
		annotationQueueRef.current = [];
		stagedScreenshotPathsRef.current.clear();
		annotationSendingRef.current = false;
		setState({ status: "idle", error: "", queuedCount: 0 });
	}, []);

	const drainAnnotationQueue = useCallback(() => {
		if (annotationSendingRef.current || !sessionIdRef.current) {
			return;
		}

		const payload = annotationQueueRef.current.shift();
		setState((current) => ({ ...current, queuedCount: annotationQueueRef.current.length }));
		if (!payload) return;

		annotationSendingRef.current = true;
		const sendGeneration = generationRef.current;
		const sendSessionId = sessionIdRef.current;
		const client = clientForSessionHost(hostIdRef.current);
		setState({ status: "sending", error: "", queuedCount: annotationQueueRef.current.length });

		void (async () => {
			let sent = false;
			let failureMessage = appI18n.t("browser.unableSendAnnotation");
			try {
				let screenshotPaths = stagedScreenshotPathsRef.current.get(payload);
				if (!screenshotPaths) {
					const attachments = [
						...payload.session.screenshots.map(({ mimeType, data }) => ({ mimeType, data })),
						...(payload.snapshot ? [payload.snapshot] : []),
					];
					if (attachments.length > 0) {
						const staged = await client.POST("/api/v1/sessions/{sessionId}/attachments", {
							params: { path: { sessionId: sendSessionId } },
							body: { attachments },
						});
						if (staged.error || !staged.data) {
							failureMessage = apiErrorMessage(staged.error, appI18n.t("browser.unableSendAnnotation"));
							return;
						}
						screenshotPaths = staged.data.paths;
						stagedScreenshotPathsRef.current.set(payload, screenshotPaths);
					} else {
						screenshotPaths = [];
					}
				}
				let sendPayload = payload;
				if (hostIdRef.current && sourcePreviewUrlRef.current) {
					let pageUrl = "";
					try {
						pageUrl = await aoBridge.remotes.resolvePreviewUrl(hostIdRef.current, sendSessionId, payload.session.page.url);
					} catch { /* A disconnected host cannot resolve a preview capability. */ }
					sendPayload = { ...payload, session: { ...payload.session, page: { ...payload.session.page, url: pageUrl } } };
				}
				const message = formatBrowserAnnotationMessage(sendPayload, { screenshotPaths });
				const { error } = await client.POST("/api/v1/sessions/{sessionId}/send", {
					params: { path: { sessionId: sendSessionId } },
					body: { message, userAuthored: true },
				});
				if (error) {
					failureMessage = apiErrorMessage(error, appI18n.t("browser.unableSendAnnotation"));
					return;
				}
				sent = true;
				stagedScreenshotPathsRef.current.delete(payload);
				await window.ao?.browser.completeAnnotation?.({
					viewId: payload.viewId,
					tabId: payload.tabId,
					pageKey: payload.pageKey,
					sessionToken: payload.sessionToken,
					success: true,
				});
			} catch (error) {
				failureMessage = apiErrorMessage(error, appI18n.t("browser.unableSendAnnotation"));
			} finally {
				if (sendGeneration !== generationRef.current || sendSessionId !== sessionIdRef.current) return;
				annotationSendingRef.current = false;
				if (!sent) {
					annotationQueueRef.current.unshift(payload);
					setState({
						status: "error",
						error: failureMessage,
						queuedCount: annotationQueueRef.current.length,
					});
					return;
				}

				const queuedCount = annotationQueueRef.current.length;
				setState({ status: queuedCount > 0 ? "queued" : "sent", error: "", queuedCount });
				if (queuedCount > 0) {
					drainAnnotationQueue();
				} else {
					if (sentTimerRef.current !== null) window.clearTimeout(sentTimerRef.current);
					sentTimerRef.current = window.setTimeout(() => {
						sentTimerRef.current = null;
						setState((current) =>
							current.status === "sent" ? { status: "idle", error: "", queuedCount: 0 } : current,
						);
					}, 2_000);
				}
			}
		})();
	}, []);

	useEffect(() => {
		sessionIdRef.current = sessionId ?? "";
		hostIdRef.current = hostId;
		sourcePreviewUrlRef.current = sourcePreviewUrl;
		resetQueue();
	}, [hostId, resetQueue, sessionId, sourcePreviewUrl]);

	useEffect(() => {
		if (navUrl) return;
		resetQueue();
	}, [navUrl, resetQueue]);

	useEffect(
		() => () => {
			if (sentTimerRef.current !== null) window.clearTimeout(sentTimerRef.current);
		},
		[],
	);

	const beginPicking = useCallback(() => {
		setState((current) => ({ ...current, status: "picking", error: "" }));
	}, []);

	const cancelPicking = useCallback(() => {
		setState((current) => ({
			status: annotationQueueRef.current.length > 0 ? "queued" : current.status === "sending" ? "sending" : "idle",
			error: "",
			queuedCount: annotationQueueRef.current.length,
		}));
	}, []);

	const failPicking = useCallback((message: string) => {
		setState({ status: "error", error: message, queuedCount: annotationQueueRef.current.length });
	}, []);

	const enqueue = useCallback(
		(payload: BrowserAnnotationSubmitPayload) => {
			annotationQueueRef.current.push(payload);
			setState({ status: "queued", error: "", queuedCount: annotationQueueRef.current.length });
			drainAnnotationQueue();
		},
		[drainAnnotationQueue],
	);

	const retryQueued = useCallback(() => {
		if (annotationQueueRef.current.length === 0) return;
		setState({ status: "queued", error: "", queuedCount: annotationQueueRef.current.length });
		drainAnnotationQueue();
	}, [drainAnnotationQueue]);

	return useMemo(
		() => ({
			status: state.status,
			error: state.error,
			queuedCount: state.queuedCount,
			beginPicking,
			cancelPicking,
			enqueue,
			failPicking,
			retryQueued,
		}),
		[state.status, state.error, state.queuedCount, beginPicking, cancelPicking, enqueue, failPicking, retryQueued],
	);
}

export function BrowserPanel({
	session,
	active,
	poppedOut,
	onTogglePopOut,
	topbarHost,
}: BrowserPanelProps & { session: WorkspaceSession }) {
	const browserView = useBrowserView({
		sessionId: session.id,
		active,
		poppedOut,
		previewUrl: session.previewUrl,
		previewRevision: session.previewRevision,
		previewUnavailable: sessionPreviewUnavailable(session),
		sessionEnded: !sessionIsActive(session),
	});
	const annotationQueue = useBrowserAnnotationQueue({
		sessionId: session.id,
		navUrl: browserView.navState.url,
	});
	return (
		<BrowserPanelView
			active={active}
			annotationQueue={annotationQueue}
			browserView={browserView}
			onTogglePopOut={onTogglePopOut}
			poppedOut={poppedOut}
			session={session}
			topbarHost={topbarHost}
		/>
	);
}

// Memoized: SessionView renders several times per session switch for reasons
// that never reach this panel, and each pass re-rendered every toolbar
// tooltip and tab. Its props (the browser model included) are stable objects
// that change only when what the panel shows changes.
export const BrowserPanelView = memo(function BrowserPanelView({
	session,
	active,
	poppedOut,
	onTogglePopOut,
	browserView,
	annotationQueue,
	topbarHost,
	externalTabs = false,
	focusUrlRequest = 0,
	pendingNewTab = false,
}: BrowserPanelProps & { annotationQueue: BrowserAnnotationQueueModel; browserView: BrowserViewModel }) {
	const { t } = useTranslation();
	const prefersReducedMotion = useReducedMotion();
	const sessionEnded = Boolean(session && !sessionIsActive(session));
	const {
		viewId,
		navState,
		slotRef,
		navigate,
		navigateFromAddress = navigate,
		goBack,
		goForward,
		reload,
		stop,
		findState = { viewId: "", tabId: "", query: "", activeMatchOrdinal: 0, matches: 0, finalUpdate: true },
		findOpenRequest = 0,
		findInPage = async () => undefined,
		stopFindInPage = async () => undefined,
		tabs,
		activeTabId,
		tabNotice,
		selectTab,
		closeTab,
		muteTab = async () => undefined,
		openTab,
		reorderTabs,
		closedTabs,
		reopenClosedTab,
		agentBrowserActive,
		agentBrowserActivity,
		devtoolsState = { viewId: "", open: false, activeTabId: "" },
		profileState = { viewId: "", profileId: null, temporary: true },
		openDevTools = async () => undefined,
		closeDevTools = async () => undefined,
		annotationMode,
		annotationState = { count: 0, screenshotCount: 0, hasDraft: false },
		setAnnotationMode,
		annotationAction = async () => undefined,
		cloudSession = false,
	} = browserView;
	const userBrowser = useUserBrowser();
	const displayNavUrl = navState.url || navState.pendingUrl || "";
	const [urlInput, setUrlInput] = useState(displayNavUrl);
	// A popped-out panel is portaled outside #root; the popout flag covers that
	// case, so this one marks only a live page actively docked inside the shell.
	// Inactive panels stay mounted while the inspector is closed or covered by
	// the launcher, so leaving this set would clear the session panel surface
	// behind Quick Details.
	useDocumentFlag("data-browser-native-live", active && Boolean(navState.url) && !poppedOut);
	const [urlCopied, setUrlCopied] = useState(false);
	const [historySuggestions, setHistorySuggestions] = useState<Array<{ url: string; title?: string }>>([]);
	const historyMenuId = useId();
	const [activeHistorySuggestion, setActiveHistorySuggestion] = useState(-1);
	const [urlEditing, setUrlEditing] = useState(false);
	const urlEditingRef = useRef(urlEditing);
	urlEditingRef.current = urlEditing;
	const { beginPicking, cancelPicking, enqueue, error, failPicking, queuedCount, retryQueued, status } =
		annotationQueue;
	const hasNativeBrowser = Boolean(window.ao?.browser);
	const showStaticPreview = !hasNativeBrowser && navState.url !== "";
	// Not on an agent tab: its page is its viewer's picture of the agent's page.
	const onAgentTab = Boolean(tabs.find((tab) => tab.active)?.remote);
	const canAnnotate = Boolean(session && !sessionEnded && window.ao?.browser && viewId && navState.url && !onAgentTab);
	// An agent tab's localhost page is the host's: opened here it would be this
	// computer's own. Before the viewer's first report the tab shows the viewer
	// itself, an ao-preview-….localhost address, so that is held back too.
	const pageOnHost = onAgentTab ? isHostLocalWebLink(navState.url) : Boolean(session?.hostId && hostLoopbackUrl(navState.url));
	const canOpenElsewhere = Boolean(viewId) && canOpenInUserBrowser(navState.url, { onHost: onAgentTab || Boolean(session?.hostId) });
	const canRetryAnnotation = status === "error" && queuedCount > 0;
	const [devicePreset, setDevicePreset] = useState<string | null>(null);
	// Counts a person picking a different device frame, not re-picking the same one.
	const chooseDevicePreset = (preset: string | null) => {
		if (preset !== devicePreset) uiUsage.browserUsed("device_preset_change");
		setDevicePreset(preset);
	};
	const [customDeviceWidth, setCustomDeviceWidth] = useState("390");
	const customWidthInputRef = useRef<HTMLInputElement>(null);
	const [controlsView, setControlsView] = useState<"root" | "devices" | "profiles">("root");
	const [controlsOpen, setControlsOpen] = useState(false);
	const [runtimeReconnectPending, setRuntimeReconnectPending] = useState(false);
	const [browserProfiles, setBrowserProfiles] = useState<BrowserProfile[]>([]);
	const [profilesLoading, setProfilesLoading] = useState(false);
	const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);
	const deviceFrameWidth =
		devicePreset === CUSTOM_DEVICE_PRESET_ID
			? clampDeviceFrameWidth(Number(customDeviceWidth))
			: DEVICE_PRESETS.find((preset) => preset.id === devicePreset)?.width;
	const urlInputRef = useRef<HTMLInputElement>(null);
	const findInputRef = useRef<HTMLInputElement>(null);
	const findComposingRef = useRef(false);
	const findStateRef = useRef(findState);
	findStateRef.current = findState;
	const [findOpen, setFindOpen] = useState(false);
	const findOpenRef = useRef(findOpen);
	findOpenRef.current = findOpen;
	const [findQuery, setFindQuery] = useState("");
	const historyMenuRef = useRef<HTMLDivElement>(null);
	const historyRequestGenerationRef = useRef(0);
	const copyFeedbackTimeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	const [draggedTopTabId, setDraggedTopTabId] = useState<string | null>(null);
	const draggedTopTab = tabs.find((tab) => tab.id === draggedTopTabId);
	const {
		scrollRef: tabScrollRef,
		scrollToEnd: scrollTabsToEnd,
	} = useTabScrollEdges([tabs.length]);
	const previousTabCountRef = useRef(tabs.length);

	// Opening a tab (or a popup adding one) appends it, so reveal the newest.
	useEffect(() => {
		if (tabs.length > previousTabCountRef.current) scrollTabsToEnd();
		previousTabCountRef.current = tabs.length;
	}, [tabs.length, scrollTabsToEnd]);

	// Keep the active tab visible when selection changes (click, keyboard, or a
	// close that shifts activation), unless a drag is positioning it.
	useEffect(() => {
		if (draggedTopTabId) return;
		const region = tabScrollRef.current;
		if (!region) return;
		const activeTab = Array.from(region.querySelectorAll<HTMLElement>("[data-browser-tab-id]")).find(
			(element) => element.dataset.browserTabId === activeTabId,
		);
		if (!activeTab) return;
		const regionRect = region.getBoundingClientRect();
		const tabRect = activeTab.getBoundingClientRect();
		let nextScrollLeft = region.scrollLeft;
		if (tabRect.left < regionRect.left) nextScrollLeft -= regionRect.left - tabRect.left;
		if (tabRect.right > regionRect.right) nextScrollLeft += tabRect.right - regionRect.right;
		if (nextScrollLeft === region.scrollLeft) return;
		region.scrollTo({ behavior: "smooth", left: Math.max(0, nextScrollLeft) });
	}, [activeTabId, tabs.length, draggedTopTabId, tabScrollRef]);

	useEffect(() => {
		if (controlsView !== "profiles" || !window.ao?.browserProfiles) return;
		let canceled = false;
		setProfilesLoading(true);
		void window.ao.browserProfiles
			.list()
			.then((state) => {
				if (!canceled) setBrowserProfiles(state.profiles);
			})
			.catch(() => {
				if (!canceled) setBrowserProfiles([]);
			})
			.finally(() => {
				if (!canceled) setProfilesLoading(false);
			});
		return () => {
			canceled = true;
		};
	}, [controlsView]);

	const selectBrowserProfile = useCallback(
		(profileId: string | null, confirmed = false) => {
			if (!viewId || !window.ao?.browser) return;
			void window.ao.browser.selectProfile({ viewId, profileId, confirmed }).catch(() => undefined);
		},
		[viewId],
	);

	const switchToImportedProfile = useCallback(
		async (profileId: string) => {
			const browser = window.ao?.browser;
			if (!viewId || !browser) return false;
			try {
				await browser.selectProfile({ viewId, profileId, confirmed: false });
				return (await browser.getProfile(viewId)).profileId === profileId;
			} catch {
				return false;
			}
		},
		[viewId],
	);

	// The main process decides whether a switch needs confirming (the page has
	// navigated) and reports failures; both are shown here, inside the app,
	// rather than as native dialogs detached from the window.
	const [pendingProfileSwitch, setPendingProfileSwitch] = useState<{ profileId: string | null } | null>(null);
	const showProfileSwitchFailure = useUiStore((state) => state.showGlobalToast);
	useEffect(() => {
		if (!viewId || !window.ao?.browser) return;
		const offConfirm = window.ao.browser.onProfileSwitchConfirm((request) => {
			if (request.viewId === viewId) setPendingProfileSwitch({ profileId: request.profileId });
		});
		const offFailed = window.ao.browser.onProfileSwitchFailed((failure) => {
			if (failure.viewId !== viewId) return;
			const body = failure.reason === "agent-active" ? t("browser.profile.switchAgentActive") : failure.message;
			showProfileSwitchFailure(t("browser.profile.switchFailed"), body, "error");
		});
		return () => {
			offConfirm();
			offFailed();
		};
	}, [showProfileSwitchFailure, t, viewId]);
	// A different session's browser has its own view; never carry a prompt over.
	useEffect(() => setPendingProfileSwitch(null), [viewId]);

	useEffect(() => {
		if (!viewId) return;
		if (active) window.ao?.browser.notifyPanelUsed(viewId);
		else window.ao?.browser.notifyPanelBlur(viewId);
		return () => window.ao?.browser.notifyPanelBlur(viewId);
	}, [active, viewId]);

	useEffect(
		() =>
			window.ao?.browser.onFocusLocation((targetViewId) => {
				if (targetViewId !== viewId) return;
				// ⌘T/Ctrl+T focuses the omnibox after opening a tab. When the bar is
				// portaled into the inspector header it sits outside the panel focus
				// boundary, so restore the browser shortcut target before the input
				// takes focus — otherwise the next ⌘T/⌘W falls through to terminal
				// shortcuts and yank focus to the main pane.
				window.ao?.browser.notifyPanelUsed(viewId);
				if (document.activeElement === urlInputRef.current) {
					return;
				}
				urlInputRef.current?.focus();
				urlInputRef.current?.select();
			}),
		[viewId],
	);
	const lastHandledFocusUrlRequestRef = useRef(focusUrlRequest);
	useEffect(() => {
		if (focusUrlRequest <= lastHandledFocusUrlRequestRef.current || !active) return;
		lastHandledFocusUrlRequestRef.current = focusUrlRequest;
		if (viewId) window.ao?.browser.notifyPanelUsed(viewId);
		if (document.activeElement === urlInputRef.current) return;
		const frame = window.requestAnimationFrame(() => {
			if (document.activeElement === urlInputRef.current) return;
			urlInputRef.current?.focus();
			urlInputRef.current?.select();
		});
		return () => window.cancelAnimationFrame(frame);
	}, [active, focusUrlRequest, viewId]);
	useEffect(() => {
		if (findOpenRequest <= 0) return;
		if (findOpenRef.current) {
			setFindOpen(false);
			setFindQuery("");
			void stopFindInPage(true);
			return;
		}
		setFindOpen(true);
		setFindQuery(findStateRef.current.query);
		requestAnimationFrame(() => {
			findInputRef.current?.focus();
			findInputRef.current?.select();
		});
	}, [findOpenRequest, stopFindInPage]);
	useEffect(() => {
		if (!findOpen || findState.tabId !== activeTabId) return;
		setFindQuery(findState.query);
	}, [activeTabId, findOpen, findState.query, findState.tabId]);
	const closeFind = useCallback(() => {
		setFindOpen(false);
		setFindQuery("");
		void stopFindInPage(true);
	}, [stopFindInPage]);
	const runFind = useCallback(
		(query: string, forward = true, newSession = true) => {
			void findInPage(query, forward, newSession);
		},
		[findInPage],
	);
	const handleFindKeyDown = useCallback(
		(event: KeyboardEvent<HTMLInputElement>) => {
			if (event.key === "Escape") {
				event.preventDefault();
				closeFind();
				return;
			}
			if (event.key !== "Enter" || findComposingRef.current || !findQuery) return;
			event.preventDefault();
			runFind(findQuery, !event.shiftKey, false);
		},
		[closeFind, findQuery, runFind],
	);
	useEffect(
		() =>
			window.ao?.browser.onReopenClosedTab((targetViewId) => {
				if (targetViewId !== viewId) return;
				void reopenClosedTab();
			}),
		[reopenClosedTab, viewId],
	);

	const tabSensors = useSensors(
		useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
		useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
	);
	const handleTopTabDragEnd = useCallback(
		(event: DragEndEvent) => {
			setDraggedTopTabId(null);
			if (!event.over) return;
			const orderedIds = reorderBrowserTabs(
				tabs.map((tab) => tab.id),
				String(event.active.id),
				String(event.over.id),
			);
			if (orderedIds) reorderTabs(orderedIds);
		},
		[reorderTabs, tabs],
	);

	// Docked DevTools belongs to the native page view, which is intentionally
	// hidden while the active target is blank. Keep close available for any
	// in-flight state update, but do not offer an open action with no page.
	const canUseDevTools = hasNativeBrowser && Boolean(viewId) && Boolean(navState.url || devtoolsState.open);
	const canTakeScreenshot = hasNativeBrowser && Boolean(viewId) && Boolean(navState.url);
	const showGlobalToast = useUiStore((state) => state.showGlobalToast);
	const signinsOrgId = session?.cloud && !session.cloud.shared ? session.cloud.orgId : undefined;
	const signinsProjectId = session?.workspaceId;
	const signinsTarget = useMemo(
		() => (signinsOrgId && signinsProjectId ? { orgId: signinsOrgId, projectId: signinsProjectId } : null),
		[signinsOrgId, signinsProjectId],
	);
	const announceSigninsSent = (saved: CloudSigninsSent) => {
		if (signinsTarget) noteCloudSignins(signinsTarget, true);
		refreshSignins();
		const notes = [
			t("browser.signins.sent", { count: saved.sites, project: session?.workspaceName }),
			...(saved.siteDataRefused ? [t("browser.signins.siteDataRefused")] : []),
			...(saved.partitionedDropped ? [t("browser.signins.partitionedDropped")] : []),
			...(saved.skippedOrigins > 0 ? [t("browser.signins.siteDataTooBig")] : []),
			...(saved.failed > 0 ? [t("browser.signins.notReloaded", { count: saved.failed })] : []),
		];
		showGlobalToast(notes.join(" "), undefined, "top-center");
	};
	const [signinsOpen, setSigninsOpen] = useState(false);
	const queryClient = useQueryClient();
	const refreshSignins = useCallback(() => {
		const queryKey = ["cloud-browser-signins"];
		void queryClient.cancelQueries({ queryKey }).then(() => queryClient.invalidateQueries({ queryKey }));
	}, [queryClient]);
	useEffect(() => setSigninsOpen(false), [signinsTarget]);
	const [keepSignins, setKeepSignins] = useState<boolean | null>(null);
	const [keepConfirmOpen, setKeepConfirmOpen] = useState(false);
	const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
	const keepGeneration = useRef(0);
	const readKeepSignins = useCallback((target: { orgId: string; projectId: string }) => {
		const generation = ++keepGeneration.current;
		aoBridge.cloud.browserSigninsStatus(target).then(
			(status) => {
				if (keepGeneration.current === generation) setKeepSignins(status.keepFromSessions);
			},
			() => undefined,
		);
	}, []);
	const clearSignins = useCallback(async () => {
		if (!signinsTarget) return;
		const project = session?.workspaceName;
		const generation = ++keepGeneration.current;
		try {
			const cleared = await aoBridge.cloud.clearBrowserSignins(signinsTarget);
			refreshSignins();
			noteCloudSignins(signinsTarget, false);
			const notes = [
				t("browser.signins.cleared", { project }),
				...(keepSignins ? [t("browser.signins.keepOff", { project })] : []),
				...(cleared.failed > 0 ? [t("browser.signins.notReloaded", { count: cleared.failed })] : []),
			];
			if (keepGeneration.current === generation) {
				setKeepSignins((current) => (current === null ? null : false));
				readKeepSignins(signinsTarget);
			}
			showGlobalToast(notes.join(" "), undefined, "top-center");
		} catch (reason) {
			if (keepGeneration.current === generation) readKeepSignins(signinsTarget);
			showGlobalToast(bridgeErrorMessage(reason), undefined, "top-center");
		}
	}, [keepSignins, readKeepSignins, refreshSignins, session?.workspaceName, showGlobalToast, signinsTarget, t]);
	useEffect(() => {
		setKeepSignins(null);
		setKeepConfirmOpen(false);
		setClearConfirmOpen(false);
		if (!signinsTarget) return;
		readKeepSignins(signinsTarget);
		return () => {
			keepGeneration.current += 1;
		};
	}, [readKeepSignins, signinsTarget]);
	const changeKeepSignins = useCallback(async (keep: boolean) => {
		if (!signinsTarget) return;
		const project = session?.workspaceName;
		const generation = ++keepGeneration.current;
		try {
			const kept = await aoBridge.cloud.keepBrowserSignins({ ...signinsTarget, keep });
			if (keepGeneration.current === generation) setKeepSignins(kept.keepFromSessions);
			const done = t(keep ? "browser.signins.keepOn" : "browser.signins.keepOff", { project });
			showGlobalToast(kept.failed > 0 ? `${done} ${t("browser.signins.notReloaded", { count: kept.failed })}` : done, undefined, "top-center");
		} catch (reason) {
			if (keepGeneration.current === generation) readKeepSignins(signinsTarget);
			showGlobalToast(bridgeErrorMessage(reason), undefined, "top-center");
		}
	}, [readKeepSignins, session?.workspaceName, showGlobalToast, signinsTarget, t]);
	const browserDownloads = useBrowserDownloads();
	const [downloadsOpen, setDownloadsOpen] = useState(false);
	const knownDownloadIds = useRef<Set<string> | null>(null);
	const observedInitialDownloads = useRef(false);
	const hasActiveDownload = browserDownloads.downloads.some(
		(download) => download.status === "progressing" || download.status === "paused" || download.status === "blocked",
	);
	useEffect(() => {
		if (!browserDownloads.initialized) return;
		const nextIds = new Set(browserDownloads.downloads.map((download) => download.id));
		if (!observedInitialDownloads.current) {
			observedInitialDownloads.current = true;
			knownDownloadIds.current = nextIds;
			return;
		}
		const previousIds = knownDownloadIds.current;
		const hasNewDownload = previousIds
			? browserDownloads.downloads.some((download) => !previousIds.has(download.id))
			: false;
		if (active && hasNewDownload) setDownloadsOpen(true);
		knownDownloadIds.current = nextIds;
	}, [active, browserDownloads.downloads, browserDownloads.initialized]);

	const takeScreenshot = useCallback(async () => {
		if (!viewId || !window.ao?.browser) return;
		try {
			await window.ao.browser.captureScreenshot(viewId);
			showGlobalToast(t("browser.screenshotCopied"), undefined, "top-center");
		} catch {
			showGlobalToast(t("browser.screenshotFailed"), undefined, "top-center");
		}
	}, [showGlobalToast, t, viewId]);

	// The browser menu's way out, for any page detection did not catch.
	const openPageElsewhere = useCallback(async () => {
		try {
			const used = await window.ao?.browser.openInUserBrowser(viewId);
			showGlobalToast(
				used?.name ? t("browser.continueElsewhere.openedIn", { browser: used.name }) : t("browser.continueElsewhere.openedInYourBrowser"),
				undefined,
				"top-center",
			);
		} catch {
			showGlobalToast(t("browser.continueElsewhere.failed"), undefined, "top-center");
		}
	}, [showGlobalToast, t, viewId]);

	useEffect(() => {
		if (!pendingNewTab) return;
		setUrlInput("");
		setUrlEditing(true);
		if (viewId) window.ao?.browser.notifyPanelUsed(viewId);
		const frame = window.requestAnimationFrame(() => {
			urlInputRef.current?.focus();
		});
		return () => window.cancelAnimationFrame(frame);
	}, [pendingNewTab, viewId]);
	useEffect(() => {
		if (urlEditingRef.current && !displayNavUrl) return;
		setUrlInput(displayNavUrl);
		setUrlCopied(false);
		clearTimeout(copyFeedbackTimeoutRef.current);
		setHistorySuggestions([]);
		setActiveHistorySuggestion(-1);
		// A prior submit (typed, or pasted, then Enter) leaves the caret at the
		// end of the old value; the browser keeps that same horizontal scroll
		// position for the new value, scrolling the scheme/host off the left
		// edge (e.g. showing "://example.com" instead of "https://example.com").
		// Reset it once the DOM has the new value committed, so the address is
		// readable from the start like a real address bar after navigating.
		const frame = window.requestAnimationFrame(() => {
			if (urlInputRef.current) urlInputRef.current.scrollLeft = 0;
		});
		return () => {
			window.cancelAnimationFrame(frame);
			clearTimeout(copyFeedbackTimeoutRef.current);
		};
	}, [displayNavUrl]);

	useEffect(() => {
		const generation = ++historyRequestGenerationRef.current;
		const query = urlInput.trim();
		if (
			!urlEditing ||
			!window.ao?.browser ||
			!viewId ||
			!profileState.profileId ||
			query === navState.url ||
			query.length < 1
		) {
			setHistorySuggestions([]);
			return;
		}
		let current = true;
		const timer = window.setTimeout(() => {
			void window.ao!.browser.historySuggestions({ viewId, query }).then(
				(suggestions) => {
					if (!current || historyRequestGenerationRef.current !== generation) return;
					setHistorySuggestions(suggestions.slice(0, MAX_HISTORY_SUGGESTIONS));
					setActiveHistorySuggestion(-1);
				},
				() => {
					if (!current || historyRequestGenerationRef.current !== generation) return;
					setHistorySuggestions([]);
					setActiveHistorySuggestion(-1);
				},
			);
		}, 120);
		return () => {
			current = false;
			window.clearTimeout(timer);
		};
	}, [navState.url, profileState.profileId, urlEditing, urlInput, viewId]);

	useLayoutEffect(() => {
		if (!urlEditing) return;
		urlInputRef.current?.select();
	}, [urlEditing]);

	useEffect(() => {
		const onPageFocus = window.ao?.browser.onPageFocus;
		if (!onPageFocus) return;
		return onPageFocus((focusedViewId) => {
			if (focusedViewId !== viewId) return;
			historyRequestGenerationRef.current += 1;
			urlInputRef.current?.blur();
			setUrlEditing(false);
			setUrlInput(displayNavUrl);
			setHistorySuggestions([]);
			setActiveHistorySuggestion(-1);
		});
	}, [displayNavUrl, viewId]);

	useEffect(() => {
		const offSubmit = window.ao?.browser.onAnnotationSubmit((payload) => {
			if (payload.viewId !== viewId) return;
			enqueue(payload);
		});
		const offCancel = window.ao?.browser.onAnnotationCancel((payload) => {
			if (payload.viewId !== viewId) return;
			cancelPicking();
		});
		return () => {
			offSubmit?.();
			offCancel?.();
		};
	}, [cancelPicking, enqueue, viewId]);

	const navigateFromAddressBar = (url: string) => {
		historyRequestGenerationRef.current += 1;
		urlInputRef.current?.blur();
		setUrlEditing(false);
		setUrlInput(url);
		setHistorySuggestions([]);
		setActiveHistorySuggestion(-1);
		uiUsage.browserUsed("addressbar_navigation");
		void navigateFromAddress(url);
	};

	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		const nextURL = urlInput.trim();
		if (nextURL) navigateFromAddressBar(nextURL);
	};

	const handleURLChange = (value: string) => {
		historyRequestGenerationRef.current += 1;
		setUrlInput(value);
		setActiveHistorySuggestion(-1);
	};

	const handleURLKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "Escape") {
			event.preventDefault();
			historyRequestGenerationRef.current += 1;
			setHistorySuggestions([]);
			setActiveHistorySuggestion(-1);
			return;
		}
		if (historySuggestions.length === 0) return;
		if (event.key === "ArrowDown" || event.key === "ArrowUp") {
			event.preventDefault();
			const direction = event.key === "ArrowDown" ? 1 : -1;
			setActiveHistorySuggestion((current) => {
				if (current < 0) return direction > 0 ? 0 : historySuggestions.length - 1;
				return (current + direction + historySuggestions.length) % historySuggestions.length;
			});
			return;
		}
		if (event.key === "Enter" && activeHistorySuggestion >= 0) {
			event.preventDefault();
			navigateFromAddressBar(historySuggestions[activeHistorySuggestion]!.url);
			return;
		}
	};

	const endUrlEditing = (event: FocusEvent<HTMLInputElement>) => {
		if (event.relatedTarget instanceof Node && historyMenuRef.current?.contains(event.relatedTarget)) return;
		historyRequestGenerationRef.current += 1;
		setUrlEditing(false);
		setUrlInput(displayNavUrl);
		setHistorySuggestions([]);
		setActiveHistorySuggestion(-1);
	};

	const beginUrlEditing = () => {
		setUrlEditing(true);
	};

	// A remote preview's address works only in this panel, which trusts its
	// certificate: outside AO it goes by its plain-http address.
	const externalURL = async (url: string): Promise<string> => {
		if (!session?.hostId) return url;
		// A disconnected host has no other address for it: keep the one shown.
		return aoBridge.remotes.externalUrl(session.hostId, url).catch(() => url);
	};

	const openCurrentPageExternally = async () => {
		if (!isWebLink(navState.url) || pageOnHost) return;
		await openLinkInSystemBrowser(await externalURL(navState.url));
	};

	const copyCurrentURL = async () => {
		if (!navState.url) return;
		try {
			await aoBridge.clipboard.writeText(await externalURL(navState.url));
			setUrlCopied(true);
			clearTimeout(copyFeedbackTimeoutRef.current);
			copyFeedbackTimeoutRef.current = setTimeout(() => setUrlCopied(false), 1_200);
		} catch {
			showGlobalToast(t("browser.urlCopyFailed"), undefined, "top-center");
		}
	};

	const toggleAnnotationMode = async () => {
		if (!canAnnotate || status === "sending") return;
		if (canRetryAnnotation) {
			retryQueued();
			return;
		}
		const next = !(annotationMode || status === "picking");
		try {
			await setAnnotationMode(next);
			if (next) {
				beginPicking();
			} else {
				cancelPicking();
			}
		} catch (error) {
			failPicking(error instanceof Error ? error.message : appI18n.t("browser.unableStartAnnotation"));
		}
	};

	// A blank new tab has nowhere to go on its own, so send focus straight to
	// the URL bar afterward instead of leaving the user to click into it.
	const [openingTab, setOpeningTab] = useState(false);
	const handleOpenTab = useCallback(async () => {
		uiUsage.browserUsed("tab_new");
		setOpeningTab(true);
		try {
			if ((await openTab()) === false) return;
		} finally {
			setOpeningTab(false);
		}
		urlInputRef.current?.focus();
		urlInputRef.current?.select();
	}, [openTab]);
	useEffect(
		() =>
			window.ao?.browser.onNewTab?.((targetViewId) => {
				if (targetViewId === viewId) void handleOpenTab();
			}),
		[handleOpenTab, viewId],
	);

	const handleSelectTab = useCallback(
		async (tabId: string) => {
			try {
				await selectTab(tabId);
			} catch {
				// The existing tab remains active.
			}
		},
		[selectTab],
	);
	const handleCloseTab = useCallback(
		(tabId: string) => {
			void closeTab(tabId);
		},
		[closeTab],
	);
	const handleMuteTab = useCallback(
		(tabId: string, muted: boolean) => {
			void muteTab(tabId, muted);
		},
		[muteTab],
	);

	const annotationStatusLabel =
		status === "picking"
			? t("browser.pickElement")
			: status === "queued"
				? queuedCount > 1
					? t("browser.queuedCount", { count: queuedCount })
					: t("browser.queued")
				: status === "sending"
					? t("browser.sending")
					: status === "sent"
						? t("browser.sent")
						: status === "error"
							? error
							: "";
	const agentStatusLabel = agentActivityLabel(agentBrowserActivity, agentBrowserActive);
	const runtimeState = useBrowserRuntimeState();
	// A handshake in flight (launch, Reconnect, a daemon restart's first redial) is
	// not a disconnect yet; alarming then would flash the alert on every relink.
	const sessionHostId = session?.hostId;
	const { hosts: lendHosts } = useLendHosts(Boolean(sessionHostId));
	const lentTo = sessionHostId ? lendHosts.find((host) => host.hostId === sessionHostId && host.lend?.browser)?.label : undefined;
	const runtimeDisconnected =
		hasNativeBrowser && runtimeState !== null && !runtimeState.connected && !runtimeState.connecting;
	const runtimeRejectedMessage = runtimeState?.rejected ? t(browserRuntimeRejectedKey(runtimeState.rejectionCode)) : null;
	const reconnectRuntime = useCallback(async () => {
		setRuntimeReconnectPending(true);
		try {
			await window.ao?.browser.reconnectRuntime();
		} finally {
			setRuntimeReconnectPending(false);
		}
	}, []);
	const suggestionsOpen = urlEditing && historySuggestions.length > 0;
	const currentURLIsWeb = isWebLink(navState.url);
	const isLoading = navState.isLoading;
	const isBlankTabLoading = isLoading && navState.url === "" && !navState.error;
	const loadingTarget = displayNavUrl ? getDisplayUrl(displayNavUrl) : "";
	const copyURLLabel = t(urlCopied ? "browser.urlCopied" : "browser.copyUrl");
	const browserAddressBar = (
		<form
			className={cn(
				"browser-panel__address-bar min-w-0 flex-1",
				urlEditing && "browser-panel__address-bar--editing",
			)}
			data-testid="browser-address-bar"
			onFocusCapture={() => {
				// When docked, this form is portaled into the inspector header and is
				// therefore outside the browser-panel focus boundary below. Restore the
				// browser shortcut target when its address input receives focus.
				if (viewId) window.ao?.browser.notifyPanelUsed(viewId);
			}}
			onSubmit={submit}
		>
			<Popover
				onOpenChange={(open) => {
					if (!open && suggestionsOpen) {
						historyRequestGenerationRef.current += 1;
						setHistorySuggestions([]);
						setActiveHistorySuggestion(-1);
					}
				}}
				open={suggestionsOpen}
			>
				<PopoverAnchor asChild>
					<div className="browser-panel__url-wrap relative min-w-0 flex-1">
						<Input
							aria-activedescendant={activeHistorySuggestion >= 0 ? `${historyMenuId}-${activeHistorySuggestion}` : undefined}
							aria-controls={suggestionsOpen ? historyMenuId : undefined}
							aria-expanded={suggestionsOpen}
							aria-haspopup="listbox"
							aria-label={t("browser.url")}
							className="browser-panel__url-input h-browser-url text-xs"
							onBlur={endUrlEditing}
							onChange={(event) => handleURLChange(event.target.value)}
							onClick={() => urlInputRef.current?.select()}
							onFocus={beginUrlEditing}
							onKeyDown={handleURLKeyDown}
							placeholder={t("browser.urlPlaceholder")}
							ref={urlInputRef}
							value={pendingNewTab || urlEditing || poppedOut ? urlInput : getDisplayUrl(displayNavUrl)}
						/>
						{navState.url ? (
							<BrowserControlTooltip label={copyURLLabel}>
								<Button
									aria-label={copyURLLabel}
									className={cn(
										"browser-panel__url-copy",
										!currentURLIsWeb && "browser-panel__url-copy--only",
									)}
									onClick={() => void copyCurrentURL()}
									size="icon-sm"
									type="button"
									variant="quiet"
								>
									<span className="relative size-icon-md">
										<Copy
											aria-hidden="true"
											className={cn(
												"absolute inset-0 size-icon-md transition-[opacity,transform] duration-normal motion-reduce:transition-none",
												urlCopied ? "scale-75 opacity-0" : "scale-100 opacity-100",
											)}
										/>
										<Check
											aria-hidden="true"
											className={cn(
												"absolute inset-0 size-icon-md text-success transition-[opacity,transform] duration-normal motion-reduce:transition-none",
												urlCopied ? "scale-100 opacity-100" : "scale-75 opacity-0",
											)}
										/>
									</span>
								</Button>
							</BrowserControlTooltip>
						) : null}
						{/* On an agent's host page, aria-disabled rather than disabled: a
						    disabled button would lose the tooltip that says why. */}
						{currentURLIsWeb ? (
							<BrowserControlTooltip label={pageOnHost ? t("browser.agentPageOnHost") : t("inspector.openInSystemBrowser")}>
									<Button
										aria-disabled={pageOnHost || undefined}
										aria-label={t("inspector.openInSystemBrowser")}
										className="browser-panel__url-external"
										onClick={() => void openCurrentPageExternally()}
										size="icon-sm"
										type="button"
										variant="quiet"
									>
										<ExternalLink aria-hidden="true" className={cn("size-icon-md", pageOnHost && "opacity-50")} />
									</Button>
							</BrowserControlTooltip>
						) : null}
					</div>
				</PopoverAnchor>
				<PopoverContent
					align="start"
					aria-label={t("browser.urlSuggestions")}
					className={cn(
						SETTINGS_MENU_SURFACE,
						"browser-panel__history-suggestions",
					)}
					data-browser-native-overlay="true"
					id={historyMenuId}
					onOpenAutoFocus={(event) => event.preventDefault()}
					ref={historyMenuRef}
					role="listbox"
					sideOffset={4}
				>
					{historySuggestions.map((suggestion, index) => (
						<Pressable
							aria-selected={index === activeHistorySuggestion}
							className={cn(
								SETTINGS_MENU_ROW,
								"flex w-full items-center gap-2.5 px-2.5 py-2",
								index === activeHistorySuggestion && "bg-settings-menu-selected text-settings-title",
							)}
							id={`${historyMenuId}-${index}`}
							key={suggestion.url}
							onClick={() => navigateFromAddressBar(suggestion.url)}
							onMouseDown={(event) => event.preventDefault()}
							onPointerMove={() => setActiveHistorySuggestion(index)}
							role="option"
							type="button"
						>
							<BrowserSuggestionIcon
								cachedFavicon={faviconForOpenTab(suggestion.url, tabs)}
								url={suggestion.url}
								viewId={viewId}
							/>
							<span className="min-w-0 flex-1">
								{suggestion.title ? (
									<span className="block truncate text-control text-settings-title">{suggestion.title}</span>
								) : null}
								<span className="block truncate text-caption text-settings-muted">{suggestion.url}</span>
							</span>
						</Pressable>
					))}
				</PopoverContent>
			</Popover>
		</form>
	);
	const browserTabBar = (
		<div className="browser-panel__tab-bar" data-testid="browser-tab-bar">
			<DndContext
				collisionDetection={closestCenter}
				modifiers={browserTopTabDragModifiers}
				onDragCancel={() => setDraggedTopTabId(null)}
				onDragEnd={handleTopTabDragEnd}
				onDragStart={({ active }) => setDraggedTopTabId(String(active.id))}
				sensors={tabSensors}
			>
				<SortableContext items={tabs.map((tab) => tab.id)} strategy={horizontalListSortingStrategy}>
					<div className="browser-panel__tab-region">
						<div
							aria-label={t("browser.tabs")}
							className="browser-panel__tab-strip edge-fade edge-fade-x"
							data-tab-strip
							onKeyDown={draggedTopTabId ? undefined : handleTabListKeyDown}
							ref={tabScrollRef}
							role="tablist"
						>
							{tabs.map((tab) => (
								<SortableBrowserTopTab
									isLoading={Boolean(tab.isLoading) || (tab.id === activeTabId && isLoading)}
									key={tab.id}
									onClose={handleCloseTab}
									onMute={handleMuteTab}
									onSelect={handleSelectTab}
									pendingUrl={tab.pendingUrl ?? (tab.id === activeTabId ? navState.pendingUrl : undefined)}
									selected={tab.id === activeTabId}
									tab={tab}
								/>
							))}
						</div>
					</div>
				</SortableContext>
				<DragOverlay adjustScale={false} dropAnimation={null} modifiers={browserTopTabDragModifiers}>
					{draggedTopTab ? <BrowserTopTabDragOverlay tab={draggedTopTab} /> : null}
				</DragOverlay>
			</DndContext>
			{/* The session strip's New terminal button, in its action slot. */}
			<div className="workspace-topbar-actions shrink-0 pl-(--gap-topbar-control)" data-tab-strip-action>
				<BrowserControlTooltip label={t("browser.openNewTab")}>
					<Button
						aria-label={t("browser.openNewTab")}
						className={cn(draggedTopTabId && "browser-panel__tab-new--dragging")}
						loading={openingTab}
						onClick={() => void handleOpenTab()}
						size="icon-sm"
						type="button"
						variant="quiet"
					>
						<Plus aria-hidden="true" className="size-icon-sm" />
					</Button>
				</BrowserControlTooltip>
			</div>
		</div>
	);
	const annotationIdle = annotationState.count === 0 && !annotationState.hasDraft;
	const annotationToolbar = (
		<div className="browser-panel__toolbar browser-panel__toolbar--annotation">
			<div className="browser-panel__annotation-actions">
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							aria-label={t("browser.annotationDiscardAllComments")}
							className="browser-panel__annotation-discard hover:before:opacity-0"
							disabled={annotationIdle && annotationState.screenshotCount === 0}
							onClick={() => void annotationAction("discard-all")}
							size="icon-sm"
							type="button"
							variant="destructive-ghost"
						>
							<Trash2 aria-hidden="true" className="size-icon-md" />
						</Button>
					</TooltipTrigger>
					<TooltipContent data-browser-native-overlay="true" side="bottom">
						{t("browser.annotationDiscardAll")}
					</TooltipContent>
				</Tooltip>
			</div>
			<div className="browser-panel__annotation-context">
				{annotationIdle ? (
					<span className="browser-panel__annotation-hint">{t("browser.annotationEmptyHint")}</span>
				) : (
					<>
						{annotationState.count > 0 ? (
							<span aria-hidden="true" className="browser-panel__annotation-status-dot" />
						) : null}
						<span className="browser-panel__annotation-count">
							{t("browser.annotationCount", { count: annotationState.count })}
						</span>
					</>
				)}
			</div>
			<div className="browser-panel__annotation-actions browser-panel__annotation-actions--trailing">
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							aria-label={t("browser.takeScreenshot")}
							onClick={() => void annotationAction("capture")}
							size="icon-sm"
							type="button"
							variant="quiet"
						>
							<Camera aria-hidden="true" className="size-icon-md" />
							{annotationState.screenshotCount > 0 ? (
								<span className="browser-panel__annotation-icon-count">{annotationState.screenshotCount}</span>
							) : null}
						</Button>
					</TooltipTrigger>
					<TooltipContent data-browser-native-overlay="true" side="bottom">
						{t("browser.takeScreenshot")}
					</TooltipContent>
				</Tooltip>
				<Tooltip>
					<TooltipTrigger asChild>
						<Button
							aria-label={t("browser.annotationOriginalPage")}
							disabled={annotationIdle}
							onBlur={() => void annotationAction("restore-preview")}
							onKeyDown={(event) => {
								if ((event.key !== "Enter" && event.key !== " ") || event.repeat) return;
								event.preventDefault();
								void annotationAction("preview-original");
							}}
							onKeyUp={(event) => {
								if (event.key !== "Enter" && event.key !== " ") return;
								void annotationAction("restore-preview");
							}}
							onPointerCancel={() => void annotationAction("restore-preview")}
							onPointerDown={() => void annotationAction("preview-original")}
							onPointerLeave={() => void annotationAction("restore-preview")}
							onPointerUp={() => void annotationAction("restore-preview")}
							size="icon-sm"
							type="button"
							variant="quiet"
						>
							<Eye aria-hidden="true" className="size-icon-md" />
						</Button>
					</TooltipTrigger>
					<TooltipContent data-browser-native-overlay="true" side="bottom">
						{t("browser.annotationOriginal")}
					</TooltipContent>
				</Tooltip>
				<span aria-hidden="true" className="browser-panel__annotation-separator" />
				<Button
					aria-label={t("browser.annotationSendAll")}
					className="browser-panel__annotation-send"
					disabled={annotationIdle}
					onClick={() => void annotationAction("submit")}
					size="sm"
					type="button"
					variant={annotationIdle ? "ghost" : "primary"}
				>
					{t("browser.annotationSend")}
					{annotationState.count > 0 ? (
						<span className="browser-panel__annotation-send-count">{annotationState.count}</span>
					) : null}
				</Button>
			</div>
		</div>
	);
	const browserNavButtons = (
		<>
			<BrowserControlTooltip label={t("browser.back")}>
				<span className="browser-panel__navigation-control inline-flex">
					<Button
						aria-label={t("browser.back")}
						className="browser-panel__navigation-btn"
						disabled={!navState.canGoBack}
						onClick={() => void goBack()}
						size="icon-sm"
						type="button"
						variant="quiet"
					>
						<ArrowLeft aria-hidden="true" className="size-icon-md" />
					</Button>
				</span>
			</BrowserControlTooltip>
			<BrowserControlTooltip label={t("browser.forward")}>
				<span className="browser-panel__navigation-control inline-flex">
					<Button
						aria-label={t("browser.forward")}
						className="browser-panel__navigation-btn"
						disabled={!navState.canGoForward}
						onClick={() => void goForward()}
						size="icon-sm"
						type="button"
						variant="quiet"
					>
						<ArrowRight aria-hidden="true" className="size-icon-md" />
					</Button>
				</span>
			</BrowserControlTooltip>
			<BrowserControlTooltip label={navState.isLoading ? t("browser.stop") : t("browser.reload")}>
				<Button
					aria-label={navState.isLoading ? t("browser.stop") : t("browser.reload")}
					className="browser-panel__navigation-btn"
					onClick={() => void (navState.isLoading ? stop() : reload())}
					size="icon-sm"
					type="button"
					variant="quiet"
				>
					{navState.isLoading ? (
						<X aria-hidden="true" className="size-icon-md" />
					) : (
						<RefreshCw aria-hidden="true" className="size-icon-md" />
					)}
				</Button>
			</BrowserControlTooltip>
		</>
	);
	const browserToolbarActions = (
		<>
			{cloudSession && tabs.length > 0 ? (
				<CloudSessionTabLocation
					onAgentTab={onAgentTab}
					onSendSignins={signinsTarget ? () => setSigninsOpen(true) : undefined}
					signinsTarget={signinsTarget}
				/>
			) : null}
			{lentTo ? (
				<span className="min-w-0 truncate text-caption text-muted-foreground" data-testid="browser-lent-label">
					{t("browser.lentTo", { name: lentTo })}
				</span>
			) : null}
			{runtimeDisconnected ? (
				<div className="flex min-w-0 items-center gap-1.5 text-caption text-destructive" data-testid="browser-runtime-alert" role="alert">
					<span className="truncate" title={runtimeRejectedMessage ?? undefined}>
						{runtimeRejectedMessage ?? t("browser.runtimeDisconnected")}
					</span>
					{/* Reconnecting sends the same token, which the daemon would refuse again. */}
					{runtimeState.rejected ? null : (
						<Button
							className="shrink-0"
							disabled={runtimeReconnectPending}
							onClick={() => void reconnectRuntime()}
							size="sm"
							type="button"
							variant="secondary"
						>
							{t("browser.reconnectRuntime")}
						</Button>
					)}
				</div>
			) : null}
				{annotationStatusLabel ? (
					<span className="sr-only" role="status">
						{annotationStatusLabel}
					</span>
				) : agentStatusLabel ? (
					<span aria-live="polite" className="sr-only" role="status">
						{agentStatusLabel}
					</span>
				) : null}
				{tabNotice ? (
					<span className="max-w-24 truncate text-caption text-accent" role="status">
						{tabNotice}
					</span>
				) : null}
				<BrowserControlTooltip
					label={
						annotationStatusLabel ||
						agentStatusLabel ||
						(canRetryAnnotation
							? t("browser.retryAnnotation")
							: onAgentTab
								? t("browser.annotateAgentTab")
								: t("browser.annotate"))
					}
				>
					<span className="inline-flex">
							<Button
								aria-label={
									canRetryAnnotation
										? t("browser.retryAnnotation")
										: annotationMode || status === "picking"
											? t("browser.cancelAnnotation")
											: t("browser.annotate")
								}
								aria-pressed={annotationMode || status === "picking"}
								className="browser-panel__annotate-btn relative aria-pressed:before:opacity-0"
								disabled={!canAnnotate || status === "sending"}
								onClick={() => void toggleAnnotationMode()}
								size="icon-sm"
								type="button"
								variant="quiet"
							>
								<MousePointer2 aria-hidden="true" className="size-icon-md" />
								{annotationStatusLabel ? (
									<span
										aria-hidden="true"
										className={cn(
											"pointer-events-none absolute -right-0.5 -top-0.5 size-1.5 rounded-full",
											status === "error" ? "bg-destructive" : "bg-status-needs-you",
										)}
									/>
								) : agentStatusLabel ? (
									<span aria-hidden="true" className="pointer-events-none absolute -right-0.5 -top-0.5 size-1.5 rounded-full bg-accent" />
								) : null}
							</Button>
					</span>
				</BrowserControlTooltip>
				{browserDownloads.downloads.length > 0 ? (
					<DropdownMenu
						onOpenChange={(open) => {
							setDownloadsOpen(open);
						}}
						open={downloadsOpen}
					>
						<BrowserControlTooltip disabled={downloadsOpen} label={t("browser.downloads.title")}>
							<DropdownMenuTrigger asChild>
									<Button
									aria-label={t("browser.downloads.title")}
									className={cn("relative", hasActiveDownload && "text-accent")}
										size="icon-sm"
										type="button"
										variant="quiet"
									>
										<Download aria-hidden="true" className="size-icon-md" />
										{hasActiveDownload ? <span aria-hidden="true" className="absolute right-0.5 top-0.5 size-1.5 rounded-full bg-accent" /> : null}
									</Button>
							</DropdownMenuTrigger>
						</BrowserControlTooltip>
						<DropdownMenuContent
							align="end"
							className="w-96 p-0"
							data-browser-native-overlay="true"
						>
							<div className="flex items-center justify-between border-b border-border px-3 py-2">
								<p className="text-xs font-semibold">{t("browser.downloads.title")}</p>
								<Button onClick={() => openGlobalSettings("browserProfiles")} size="sm" type="button" variant="ghost">
									{t("browser.downloads.showAll")}
								</Button>
							</div>
							<BrowserDownloadsList
								compact
								downloads={browserDownloads.downloads.slice(0, 5)}
								error={browserDownloads.error}
								onAction={(id, action) => void browserDownloads.action(id, action)}
							/>
						</DropdownMenuContent>
					</DropdownMenu>
				) : null}
				{onTogglePopOut ? (
					<BrowserControlTooltip label={t(poppedOut ? "common.returnToPanel" : "common.maximize")}>
						<Button
							aria-label={t(poppedOut ? "common.returnToPanel" : "common.maximize")}
							onClick={() => onTogglePopOut(!poppedOut)}
							size="icon-sm"
							type="button"
							variant="quiet"
						>
							{poppedOut ? <Minimize2 aria-hidden="true" className="size-icon-md" /> : <Maximize2 aria-hidden="true" className="size-icon-md" />}
						</Button>
					</BrowserControlTooltip>
				) : null}
				<DropdownMenu
					onOpenChange={(open) => {
						setControlsOpen(open);
						if (!open) setControlsView("root");
					}}
				>
					<BrowserControlTooltip disabled={controlsOpen} label={t("browser.controls")}>
						<DropdownMenuTrigger asChild>
								<Button
									aria-label={t("browser.controls")}
									size="icon-sm"
									type="button"
									variant="quiet"
								>
									<MoreVertical aria-hidden="true" className="size-icon-md" />
								</Button>
						</DropdownMenuTrigger>
					</BrowserControlTooltip>
					<DropdownMenuContent
						align="end"
						className={controlsView === "root" ? "w-56" : "w-64"}
						data-browser-native-overlay="true"
					>
						{controlsView === "devices" ? (
							<>
								<DropdownMenuItem
									className="gap-1.5"
									onSelect={(event) => {
										event.preventDefault();
										setControlsView("root");
									}}
								>
									<ChevronRight aria-hidden="true" className="size-icon-sm rotate-180 text-passive" />
									{t("browser.devicePreset")}
								</DropdownMenuItem>
								<div className="my-1 h-px bg-border" role="separator" />
						<DropdownMenuItem className="gap-1.5" onSelect={() => chooseDevicePreset(null)}>
							<span className="flex size-4 shrink-0 items-center justify-center">
								{devicePreset === null ? <Check aria-hidden="true" className="text-accent" /> : null}
							</span>
							{t("browser.deviceFit")}
						</DropdownMenuItem>
						<div className="my-1 h-px bg-border" role="separator" />
						<div className="board-scrollbar flex max-h-72 flex-col gap-px overflow-y-auto pr-0.5">
							{DEVICE_PRESETS.map((preset) => {
								const PresetIcon = preset.category === "tablet" ? Tablet : Smartphone;
								return (
									<DropdownMenuItem
										className="gap-1.5"
										key={preset.id}
										onSelect={() => chooseDevicePreset(preset.id)}
									>
										<span className="flex size-4 shrink-0 items-center justify-center">
											{devicePreset === preset.id ? <Check aria-hidden="true" className="text-accent" /> : null}
										</span>
										<PresetIcon aria-hidden="true" className="size-icon-sm shrink-0 text-passive" />
										<span className="flex-1 truncate">{preset.label}</span>
										<span className="shrink-0 font-mono text-caption text-passive">
											{preset.width}×{preset.height}
										</span>
									</DropdownMenuItem>
								);
							})}
						</div>
						<div className="my-1 h-px bg-border" role="separator" />
						<DropdownMenuItem
							className="gap-1.5"
							// Radix re-focuses an item on pointer move/leave, which would pull focus
							// out of the width field while the mouse drifts over the row.
							onPointerMove={(event) => event.preventDefault()}
							onPointerLeave={(event) => event.preventDefault()}
							onSelect={(event) => {
								event.preventDefault();
								customWidthInputRef.current?.focus();
							}}
						>
							<span className="flex size-4 shrink-0 items-center justify-center">
								{devicePreset === CUSTOM_DEVICE_PRESET_ID ? <Check aria-hidden="true" className="text-accent" /> : null}
							</span>
							<span className="flex-1">{t("browser.deviceCustomWidth")}</span>
							<Input
								aria-label={t("browser.deviceCustomWidth")}
								ref={customWidthInputRef}
								className="h-6 w-16 shrink-0 px-1.5 text-right font-mono text-caption"
								inputMode="numeric"
								max={MAX_DEVICE_FRAME_WIDTH}
								min={MIN_DEVICE_FRAME_WIDTH}
								onChange={(event) => {
									setCustomDeviceWidth(event.target.value);
									chooseDevicePreset(CUSTOM_DEVICE_PRESET_ID);
								}}
								onClick={(event) => event.stopPropagation()}
								onKeyDown={(event) => {
									// Escape still closes the menu; everything else is typing.
									if (event.key !== "Escape") event.stopPropagation();
								}}
								type="number"
								value={customDeviceWidth}
							/>
						</DropdownMenuItem>
							</>
						) : controlsView === "profiles" ? (
							<>
								<DropdownMenuItem
									className="gap-1.5"
									onSelect={(event) => {
										event.preventDefault();
										setControlsView("root");
									}}
								>
									<ChevronRight aria-hidden="true" className="size-icon-sm rotate-180 text-passive" />
									{t("browser.profile.label")}
								</DropdownMenuItem>
								<div className="my-1 h-px bg-border" role="separator" />
								<DropdownMenuItem className="gap-2" disabled={agentBrowserActive} onSelect={() => selectBrowserProfile(null)}>
									<span className="flex size-4 shrink-0 items-center justify-center">
										{profileState.profileId === null ? <Check aria-hidden="true" className="text-accent" /> : null}
									</span>
									<span className="flex-1 truncate">{t("browser.profile.temporary")}</span>
								</DropdownMenuItem>
								{profilesLoading ? (
									<div className="px-8 py-1.5 text-caption text-passive">{t("settings.browserProfiles.loading")}</div>
								) : (
									browserProfiles.map((profile) => (
										<DropdownMenuItem
											className="gap-2"
											disabled={agentBrowserActive}
											key={profile.id}
											onSelect={() => selectBrowserProfile(profile.id)}
										>
											<span className="flex size-4 shrink-0 items-center justify-center">
												{profileState.profileId === profile.id ? <Check aria-hidden="true" className="text-accent" /> : null}
											</span>
											<span className="flex-1 truncate">{profile.name}</span>
										</DropdownMenuItem>
									))
								)}
								<div className="my-1 h-px bg-border" role="separator" />
								<DropdownMenuItem onSelect={() => openGlobalSettings("browserProfiles")}>
									<Settings2 aria-hidden="true" className="size-icon-md" />
									{t("browser.profile.manage")}
								</DropdownMenuItem>
							</>
						) : (
							<>
								<DropdownMenuItem
									className="gap-2"
									onSelect={(event) => {
										event.preventDefault();
										setControlsView("devices");
									}}
								>
									<Monitor aria-hidden="true" className="size-icon-md shrink-0" />
									<span className="flex-1">{t("browser.devicePreset")}</span>
									{devicePreset !== null ? <span className="size-1.5 rounded-full bg-accent" /> : null}
									<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-passive" />
								</DropdownMenuItem>
								<DropdownMenuItem
									className="gap-2"
									onSelect={(event) => {
										event.preventDefault();
										setControlsView("profiles");
									}}
								>
									<UserRound aria-hidden="true" className="size-icon-md shrink-0" />
									<span className="flex-1">{t("browser.profile.label")}</span>
									<span className="max-w-20 truncate text-caption text-passive">
										{profileState.profileName ?? t("browser.profile.temporary")}
									</span>
									<ChevronRight aria-hidden="true" className="size-icon-sm shrink-0 text-passive" />
								</DropdownMenuItem>
								<DropdownMenuItem
									className="gap-2"
									disabled={!canUseDevTools}
									onSelect={() => void (devtoolsState.open ? closeDevTools() : openDevTools())}
								>
									<Bug aria-hidden="true" className="size-icon-md shrink-0" />
									<span className="flex-1">{t(devtoolsState.open ? "browser.closeDevTools" : "browser.openDevTools")}</span>
									{devtoolsState.open ? <Check aria-hidden="true" className="text-accent" /> : null}
								</DropdownMenuItem>
								<DropdownMenuItem className="gap-2" disabled={!canTakeScreenshot} onSelect={() => void takeScreenshot()}>
									<Camera aria-hidden="true" className="size-icon-md shrink-0" />
									<span className="flex-1">{t("browser.takeScreenshot")}</span>
								</DropdownMenuItem>
								<DropdownMenuItem className="gap-2" disabled={!canOpenElsewhere} onSelect={() => void openPageElsewhere()}>
									<ExternalLink aria-hidden="true" className="size-icon-md shrink-0" />
									<span className="flex-1">{continueLabel(t, userBrowser, "open")}</span>
								</DropdownMenuItem>
								<DropdownMenuItem className="gap-2" onSelect={() => openGlobalSettings("browserProfiles")}>
									<Download aria-hidden="true" className="size-icon-md shrink-0" />
									<span className="flex-1">{t("browser.downloads.title")}</span>
								</DropdownMenuItem>
								{signinsTarget ? (
									<>
										<DropdownMenuItem className="gap-2" onSelect={() => setSigninsOpen(true)}>
											<Cookie aria-hidden="true" />
											<span className="flex-1">{t("browser.signins.menuSend")}</span>
										</DropdownMenuItem>
										<DropdownMenuItem className="gap-2" onSelect={() => setClearConfirmOpen(true)}>
											<CircleMinus aria-hidden="true" />
											<span className="flex-1">{t("browser.signins.menuClear")}</span>
										</DropdownMenuItem>
										{keepSignins !== null ? (
											<DropdownMenuSwitchItem
												checked={keepSignins}
												className="gap-2"
												onSelect={() => (keepSignins ? void changeKeepSignins(false) : setKeepConfirmOpen(true))}
											>
												<History aria-hidden="true" />
												<span className="flex-1">{t("browser.signins.menuKeep")}</span>
											</DropdownMenuSwitchItem>
										) : null}
									</>
								) : null}
								{closedTabs.length > 0 ? (
									<DropdownMenuItem className="gap-2" onSelect={() => void reopenClosedTab()}>
										<RotateCcw aria-hidden="true" className="size-icon-md shrink-0" />
										<span className="flex-1">{t("browser.reopenClosedTab")}</span>
									</DropdownMenuItem>
								) : null}
							</>
						)}
					</DropdownMenuContent>
				</DropdownMenu>
				{signinsTarget ? (
					<CloudSigninsDialog
						onOpenChange={setSigninsOpen}
						onSent={announceSigninsSent}
						open={signinsOpen}
						orgId={signinsTarget.orgId}
						projectId={signinsTarget.projectId}
					/>
				) : null}
		</>
	);
	const unifiedBrowserToolbar = (
		<div
			className="browser-panel__unified-toolbar @container/browser-toolbar flex min-w-0 flex-1 items-center gap-1"
			data-testid="browser-toolbar"
			onFocusCapture={() => {
				if (viewId) window.ao?.browser.notifyPanelUsed(viewId);
			}}
			onPointerDownCapture={() => {
				if (viewId) window.ao?.browser.notifyPanelUsed(viewId);
			}}
		>
			<div className="flex shrink-0 items-center gap-0.5">{browserNavButtons}</div>
			{browserAddressBar}
			<div className="flex shrink-0 items-center gap-0.5">{browserToolbarActions}</div>
		</div>
	);
	const localImportStart = (
		<BrowserImportStart
			blank={navState.url === "" && !isBlankTabLoading}
			fallback={
				<div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center p-5 text-center text-xs text-muted-foreground">
					{navState.error ? null : <RutoIllustration className="mb-3" scene="browser" size="panel" />}
					<p>{t("browser.emptyUrl")}</p>
				</div>
			}
			onUseProfile={switchToImportedProfile}
			profileId={hasNativeBrowser ? profileState.profileId : null}
		/>
	);
	return (
		<div
			className={cn(
				"browser-panel flex h-full min-h-browser-min flex-col overflow-hidden border border-border bg-background",
			)}
			data-browser-dock-target={poppedOut ? undefined : ""}
			data-browser-native-page={active && navState.url ? "live" : "empty"}
			data-testid="browser-panel"
			onBlurCapture={(event: FocusEvent<HTMLDivElement>) => {
				if (!viewId || event.currentTarget.contains(event.relatedTarget)) return;
				// Focus moving into the portaled omnibox is still browser chrome — do
				// not drop the shortcut target or ⌘T/⌘W will create/close terminals.
				if (topbarHost && event.relatedTarget instanceof Node && topbarHost.contains(event.relatedTarget)) {
					return;
				}
				// relatedTarget is null or body/documentElement when focus leaves the
				// document entirely (e.g. into the native page after a shortcut-driven
				// tab close) or when an unmounting element drops focus to document.body.
				// That is still browser context, so keep the shortcut target.
				if (
					!event.relatedTarget ||
					event.relatedTarget === document.body ||
					event.relatedTarget === document.documentElement
				) {
					return;
				}
				window.ao?.browser.notifyPanelBlur(viewId);
			}}
			onFocusCapture={() => {
				if (viewId) window.ao?.browser.notifyPanelUsed(viewId);
			}}
			onPointerDownCapture={() => {
				if (viewId) window.ao?.browser.notifyPanelUsed(viewId);
			}}
			role="tabpanel"
		>
			{externalTabs ? (
				topbarHost ? (
					createPortal(unifiedBrowserToolbar, topbarHost)
				) : (
					<div className="flex h-inspector-tabs shrink-0 items-center gap-1 border-b border-border-strong px-2">
						{unifiedBrowserToolbar}
					</div>
				)
			) : (
				<>
					{topbarHost ? createPortal(browserAddressBar, topbarHost) : browserAddressBar}
					<div
						className="browser-panel__tab-row"
						data-testid="browser-tab-row"
					>
						{browserTabBar}
						<div className="browser-panel__toolbar" data-testid="browser-toolbar">
							{browserNavButtons}
							{browserToolbarActions}
						</div>
					</div>
				</>
			)}
			<BrowserSiteBlockRow siteBlock={navState.siteBlock} viewId={viewId} />
			<AnimatePresence initial={false}>
				{annotationMode ? (
					<motion.div
						key="annotation-toolbar"
						className="browser-panel__annotation-row"
						data-testid="browser-annotation-toolbar"
						initial={prefersReducedMotion ? false : { height: 0, opacity: 0 }}
						animate={{ height: "auto", opacity: 1 }}
						exit={prefersReducedMotion ? undefined : { height: 0, opacity: 0 }}
						transition={
							prefersReducedMotion
								? { duration: 0 }
								: { duration: MOTION_S.moderate, ease: EASE_OUT }
						}
					>
						{annotationToolbar}
					</motion.div>
				) : null}
			</AnimatePresence>
			{findOpen ? (
				<div className="browser-panel__find-row" role="search" data-testid="browser-find-row">
					<Search aria-hidden="true" className="size-icon-sm shrink-0 text-passive" />
					<input
						ref={findInputRef}
						className="browser-panel__find-input"
						value={findQuery}
						placeholder={t("browser.find.placeholder")}
						aria-label={t("browser.find.placeholder")}
						onChange={(event) => {
							const query = event.currentTarget.value;
							setFindQuery(query);
							if (!findComposingRef.current) runFind(query);
						}}
						onCompositionStart={() => {
							findComposingRef.current = true;
						}}
						onCompositionEnd={(event) => {
							findComposingRef.current = false;
							const query = event.currentTarget.value;
							setFindQuery(query);
							runFind(query);
						}}
						onKeyDown={handleFindKeyDown}
					/>
					<span className="browser-panel__find-status" aria-live="polite" aria-atomic="true">
						{findQuery
							? findState.matches > 0
								? t("browser.find.matchCount", {
									active: findState.activeMatchOrdinal,
									total: findState.matches,
								})
								: findState.finalUpdate
									? t("browser.find.noResults")
									: ""
							: ""}
					</span>
					<Pressable
						className="browser-panel__find-button"
						disabled={!findQuery}
						aria-label={t("browser.find.previous")}
						onClick={() => runFind(findQuery, false, false)}
					>
						<ChevronUp aria-hidden="true" />
					</Pressable>
					<Pressable
						className="browser-panel__find-button"
						disabled={!findQuery}
						aria-label={t("browser.find.next")}
						onClick={() => runFind(findQuery, true, false)}
					>
						<ChevronDown aria-hidden="true" />
					</Pressable>
					<Pressable
						className="browser-panel__find-button"
						aria-label={t("browser.find.close")}
						onClick={closeFind}
					>
						<X aria-hidden="true" />
					</Pressable>
				</div>
			) : null}
			<div className="browser-panel__body relative flex min-h-0 flex-1 overflow-hidden">
				{isLoading ? (
					<div
						aria-label={t("browser.loading")}
						className="browser-panel__loading-bar"
						data-testid="browser-loading-bar"
						role="progressbar"
					>
						<span aria-hidden="true" className="browser-panel__loading-bar-indicator" />
					</div>
				) : null}
				<div
					className="browser-panel__viewport relative min-h-0 flex-1 overflow-hidden"
					// The live page paints as a separate native WebContentsView, not inside
					// this div. Opening any browser overlay (e.g. the controls menu) briefly
					// raises the transparent shell above that native view so the overlay can
					// paint on top — if this div painted an opaque background here, it would
					// blank the live page for the duration. `.browser-panel__viewport` in
					// styles.css carries its own plain-CSS background for the empty/no-bridge
					// placeholder states that is NOT a Tailwind utility and so can't be
					// toggled via className — Tailwind utilities live in a lower-priority
					// cascade layer and can never override plain author CSS. Gate that CSS
					// rule with this data attribute instead, so there's exactly one place
					// deciding opacity.
					data-placeholder={!hasNativeBrowser || navState.url === "" ? "true" : undefined}
					data-testid="browser-viewport"
				>
					{/* Only the native-view slot is width-constrained for a device
					    preset — the empty/error placeholders below stay full-width
					    overlays. maxWidth caps it to whatever room the panel actually
					    has instead of overflowing a narrow docked panel. */}
					<div
						className={cn("relative mx-auto h-full", deviceFrameWidth && "border-x border-border shadow-(--shadow-popover)")}
						style={deviceFrameWidth ? { maxWidth: "100%", width: deviceFrameWidth } : undefined}
					>
						<div
							className="browser-panel__slot absolute inset-0 min-h-px min-w-px"
							data-testid="browser-device-frame"
							ref={slotRef}
						/>
					</div>
					{showStaticPreview ? <StaticPreview url={navState.url} /> : null}
					{signinsTarget && hasNativeBrowser ? (
						<CloudSigninsStart
							blank={navState.url === "" && !isBlankTabLoading}
							fallback={localImportStart}
							onSent={announceSigninsSent}
							orgId={signinsTarget.orgId}
							projectId={signinsTarget.projectId}
							projectName={session?.workspaceName}
						/>
					) : (
						localImportStart
					)}
					{isBlankTabLoading ? (
						<div className="pointer-events-none absolute inset-0 grid place-items-center p-5 text-center text-xs text-muted-foreground">
							<div
								className="flex max-w-xs items-center gap-2 text-muted-foreground"
								data-testid="browser-viewport-loading"
								role="status"
							>
								<Loader2
									aria-hidden="true"
									className="size-icon-sm shrink-0 animate-spin text-status-working motion-reduce:animate-none"
								/>
								<span className="truncate">
									{loadingTarget ? t("browser.loadingUrl", { target: loadingTarget }) : t("browser.loading")}
								</span>
							</div>
						</div>
					) : null}
					{navState.error ? (
						<p
							className={cn(
								"absolute inset-x-2.5 bottom-2.5 m-0 border border-error/35 bg-error/8 px-2.5 py-2",
								"rounded-md text-xs text-destructive",
							)}
							data-testid="browser-preview-error"
						>
							{navState.error}
						</p>
					) : null}
				</div>
			</div>
			<ConfirmDialog
				open={keepConfirmOpen}
				title={t("browser.signins.keepTitle")}
				description={
					<>
						<p>{t("browser.signins.keepBody", { project: session?.workspaceName })}</p>
						<p className="mt-1">{t("browser.signins.keepShared")}</p>
					</>
				}
				confirmLabel={t("browser.signins.keepConfirm")}
				onConfirm={() => {
					setKeepConfirmOpen(false);
					void changeKeepSignins(true);
				}}
				onOpenChange={setKeepConfirmOpen}
			/>
			<ConfirmDialog
				open={clearConfirmOpen}
				title={t("browser.signins.clearTitle", { project: session?.workspaceName })}
				description={t("browser.signins.clearBody", { project: session?.workspaceName })}
				confirmLabel={t("browser.signins.clearConfirm")}
				destructive
				initialFocus="cancel"
				onConfirm={() => {
					setClearConfirmOpen(false);
					void clearSignins();
				}}
				onOpenChange={setClearConfirmOpen}
			/>
			<ConfirmDialog
				open={pendingProfileSwitch !== null}
				title={t("browser.profile.switchTitle")}
				description={`${t("browser.profile.switchMessage")} ${t("browser.profile.switchDetail")}`}
				confirmLabel={t("browser.profile.switchConfirm")}
				// The old native alert defaulted to No: a repeated Enter from the
				// profile menu must not reload away unsaved page state.
				initialFocus="cancel"
				onConfirm={() => {
					if (!pendingProfileSwitch) return;
					setPendingProfileSwitch(null);
					selectBrowserProfile(pendingProfileSwitch.profileId, true);
				}}
				onOpenChange={(open) => {
					if (!open) setPendingProfileSwitch(null);
				}}
			/>
		</div>
	);
});

function CloudSessionTabLocation({
	onAgentTab,
	onSendSignins,
	signinsTarget,
}: {
	onAgentTab: boolean;
	onSendSignins?: () => void;
	signinsTarget: { orgId: string; projectId: string } | null;
}) {
	const { t } = useTranslation();
	const { client, ready, baseUrl, userId } = useCloudCp(onAgentTab && Boolean(signinsTarget));
	const signins = useQuery({
		queryKey: ["cloud-browser-signins", userId, baseUrl, signinsTarget?.orgId, signinsTarget?.projectId],
		enabled: ready && onAgentTab && Boolean(signinsTarget),
		retry: false,
		queryFn: ({ signal }) => client.getBrowserSignins(signinsTarget!.orgId, signinsTarget!.projectId, { signal }),
	});
	if (!onAgentTab) {
		return <BrowserLocationLabel icon={<Monitor aria-hidden="true" className="size-icon-sm shrink-0" />} label={t("browser.onThisComputer")} />;
	}
	const sites = signins.data?.saved ? signins.data.sites : 0;
	return (
		<span className="flex min-w-0 items-center gap-1.5">
			<BrowserLocationLabel
				icon={<Cloud aria-hidden="true" className="size-icon-sm shrink-0" />}
				label={sites > 0 ? t("browser.inCloudSignedIn", { count: sites }) : t("browser.inCloud")}
			/>
			{onSendSignins && signins.isSuccess ? (
				<Button className="hidden shrink-0 @2xl/browser-toolbar:inline-flex" onClick={onSendSignins} type="button" variant="link">
					{sites > 0 ? t("browser.signins.update") : t("browser.signins.menuSend")}
				</Button>
			) : null}
		</span>
	);
}

function BrowserLocationLabel({ icon, label }: { icon: ReactElement; label: string }) {
	return (
		<BrowserControlTooltip label={label}>
			<span
				aria-label={label}
				className="flex min-w-0 items-center gap-1 px-1 text-caption text-muted-foreground"
				data-testid="browser-location-label"
				role="img"
			>
				{icon}
				<span className="hidden truncate @2xl/browser-toolbar:inline">{label}</span>
			</span>
		</BrowserControlTooltip>
	);
}

function BrowserControlTooltip({
	children,
	disabled = false,
	label,
}: {
	children: ReactElement;
	disabled?: boolean;
	label: string;
}) {
	const [open, setOpen] = useState(false);
	useEffect(() => {
		if (disabled) setOpen(false);
	}, [disabled]);
	return (
		<Tooltip open={open} onOpenChange={(nextOpen) => setOpen(disabled ? false : nextOpen)}>
			<TooltipTrigger asChild>{children}</TooltipTrigger>
			<TooltipContent data-browser-native-overlay="true" side="bottom" sideOffset={4}>
				{label}
			</TooltipContent>
		</Tooltip>
	);
}

// A page's tab: the shared tab frame, with the page's favicon in the icon
// slot and the ghost close button always showing at its right end. The slot
// around it is what the strip sorts; the frame's button carries the drag
// listeners.
const SortableBrowserTopTab = memo(function SortableBrowserTopTab({
	tab,
	selected,
	isLoading,
	pendingUrl,
	onSelect,
	onClose,
	onMute,
}: {
	tab: BrowserViewModel["tabs"][number];
	selected: boolean;
	isLoading: boolean;
	pendingUrl?: string;
	onSelect: (tabId: string) => void;
	onClose: (tabId: string) => void;
	onMute: (tabId: string, muted: boolean) => void;
}) {
	const { t } = useTranslation();
	const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: tab.id });
	const tabUrl = !tab.url || tab.url === "about:blank" ? (pendingUrl ?? "") : tab.url;
	const label = browserTabLabel(tab.title, tabUrl);
	const close = useCallback(() => onClose(tab.id), [onClose, tab.id]);
	// A quiet tab needs no mute control (nothing to mute), and an agent tab's
	// page plays its audio on the remote host — muting the local viewer would
	// have no effect on what the person hears.
	const muted = tab.muted === true;
	const showMute = tab.remote === undefined && (muted || tab.audible === true);
	const muteLabel = muted ? t("browser.unmuteTab") : t("browser.muteTab");
	const closeLabel = t("browser.closeTab", { title: label.title });
	return (
		<div
			className={cn("browser-panel__tab", isDragging && "browser-panel__tab--drag-placeholder")}
			data-browser-tab-id={tab.id}
			ref={setNodeRef}
			style={{ transform: CSS.Transform.toString(transform), transition }}
		>
			<TerminalTabFrame
				action={
					showMute ? (
						<span className="flex items-center gap-1">
							<Pressable
								aria-label={muteLabel}
								aria-pressed={muted}
								className={terminalTabActionClassName}
								onClick={(event) => {
									event.stopPropagation();
									onMute(tab.id, !muted);
								}}
								onDoubleClick={(event) => event.stopPropagation()}
								type="button"
							>
								{muted ? (
									<VolumeOff aria-hidden="true" className="size-icon-sm" />
								) : (
									<VolumeOn aria-hidden="true" className="size-icon-sm" />
								)}
							</Pressable>
							<TabCloseButton label={closeLabel} onClose={close} />
						</span>
					) : (
						<TabCloseButton label={closeLabel} onClose={close} />
					)
				}
				actionPinned
				actionWide={showMute}
				active={selected}
				buttonProps={{
					...attributes,
					...listeners,
					"aria-selected": selected,
					onClick: () => void onSelect(tab.id),
					role: "tab",
					tabIndex: selected ? 0 : -1,
					title: label.title,
					type: "button",
				}}
				icon={<BrowserTabIcon favicon={tab.favicon} isLoading={isLoading} />}
				label={label.title}
				onClose={close}
			/>
		</div>
	);
});

export function BrowserTabIcon({ favicon, isLoading }: { favicon?: string; isLoading?: boolean }) {
	if (isLoading) {
		return (
			<Loader2
				aria-hidden="true"
				className="size-icon-sm animate-spin text-status-working motion-reduce:animate-none"
				data-testid="browser-tab-loading"
			/>
		);
	}
	return favicon ? (
		<img alt="" className="size-icon-sm object-cover" src={favicon} />
	) : (
		<BrowserIcon aria-hidden="true" className="size-icon-sm" />
	);
}

const noop = () => undefined;

// The tab under the pointer while it is dragged: the same frame in its
// dragging look, as a dragged session tab shows.
export const BrowserTopTabDragOverlay = memo(function BrowserTopTabDragOverlay({
	tab,
}: {
	tab: BrowserViewModel["tabs"][number];
}) {
	const { t } = useTranslation();
	const tabUrl = !tab.url || tab.url === "about:blank" ? (tab.pendingUrl ?? "") : tab.url;
	const label = browserTabLabel(tab.title, tabUrl);
	return (
		<div
			aria-hidden="true"
			className="browser-panel__tab browser-panel__tab--drag-overlay"
			data-dragging=""
			data-testid="browser-tab-drag-overlay"
			inert
		>
			<TerminalTabFrame
				action={<TabCloseButton label={t("browser.closeTab", { title: label.title })} onClose={noop} />}
				actionPinned
				active={tab.active}
				buttonProps={{ tabIndex: -1, type: "button" }}
				icon={<BrowserTabIcon favicon={tab.favicon} isLoading={Boolean(tab.isLoading)} />}
				label={label.title}
			/>
		</div>
	);
});

function agentActivityLabel(activity: BrowserViewModel["agentBrowserActivity"], active: boolean): string {
	if (!active && !activity?.active) return "";
	const action = activity?.active ? activity.action : "";
	if (!action) return appI18n.t("browser.agentUsing");
	return appI18n.t("browser.agentAction", { verb: browserActionVerb(action) });
}

// The daemon's refusal codes (backend/internal/browserruntime/broker.go). Name a
// cause only for a code that identifies one; any other refusal stays generic.
function browserRuntimeRejectedKey(code: string | undefined): MessageKey {
	switch (code) {
		case "BROWSER_RUNTIME_TOKEN_REJECTED":
			return "browser.runtimeRejectedToken";
		case "BROWSER_RUNTIME_PROTOCOL_MISMATCH":
			return "browser.runtimeRejectedVersion";
		default:
			return "browser.runtimeRejected";
	}
}

function browserActionVerb(action: string): string {
	const key = ((): MessageKey => {
		switch (action) {
			case "click":
				return "browser.verb.click";
			case "fill":
			case "type":
				return "browser.verb.type";
			case "press":
				return "browser.verb.press";
			case "hover":
				return "browser.verb.hover";
			case "scroll":
				return "browser.verb.scroll";
			case "open":
				return "browser.verb.open";
			case "wait":
				return "browser.verb.wait";
			case "snapshot":
				return "browser.verb.read";
			case "highlight":
				return "browser.verb.highlight";
			case "unhighlight":
				return "browser.verb.clearHighlight";
			case "tab-new":
				return "browser.verb.openTab";
			case "tab-select":
				return "browser.verb.switchTab";
			case "tab-close":
				return "browser.verb.closeTab";
			case "tabs":
				return "browser.verb.checkTabs";
			default:
				return "browser.verb.using";
		}
	})();
	return appI18n.t(key);
}

function getDisplayUrl(url: string): string {
	if (!url) return url;
	try {
		const parsed = new URL(url);
		if (parsed.protocol === "http:" || parsed.protocol === "https:") {
			return parsed.hostname.replace(/^www\./, "");
		}
		return url;
	} catch {
		return url;
	}
}


function webOrigin(url: string): string | undefined {
	try {
		const parsed = new URL(url);
		return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
	} catch {
		return undefined;
	}
}

function faviconForOpenTab(url: string, tabs: BrowserViewModel["tabs"]): string | undefined {
	const origin = webOrigin(url);
	if (!origin) return undefined;
	return tabs.find((tab) => tab.favicon && webOrigin(tab.url) === origin)?.favicon;
}

function BrowserSuggestionIcon({ cachedFavicon, url, viewId }: { cachedFavicon?: string; url: string; viewId: string }) {
	const origin = webOrigin(url);
	const nativeCompositionEnabled = window.ao?.browser.nativeCompositionEnabled === true;
	const directFavicon = !nativeCompositionEnabled && origin ? `${origin}/favicon.ico` : undefined;
	const [favicon, setFavicon] = useState(cachedFavicon ?? directFavicon);
	useEffect(() => {
		setFavicon(cachedFavicon ?? directFavicon);
		const historyFavicon = window.ao?.browser.historyFavicon;
		if (cachedFavicon || !nativeCompositionEnabled || !viewId || typeof historyFavicon !== "function") return;
		let current = true;
		void historyFavicon({ viewId, url }).then(
			(nextFavicon) => {
				if (current && nextFavicon) setFavicon(nextFavicon);
			},
			() => undefined,
		);
		return () => {
			current = false;
		};
	}, [cachedFavicon, directFavicon, nativeCompositionEnabled, url, viewId]);
	if (!favicon) {
		return <BrowserIcon aria-hidden="true" className="size-icon-md shrink-0 text-settings-muted" />;
	}
	return (
		<img
			alt=""
			className="size-icon-md shrink-0 rounded-sm object-contain"
			onError={() => setFavicon(undefined)}
			src={favicon}
		/>
	);
}

function StaticPreview({ url }: { url: string }) {
	return (
		<div className="absolute inset-0 overflow-auto bg-background text-foreground">
			<div className="border-b border-border bg-surface px-4 py-3">
				<div className="text-caption font-semibold uppercase tracking-wide-md text-muted-foreground">Orchestrator Preview</div>
				<div className="mt-1 truncate font-mono text-xs text-accent">{url}</div>
			</div>
			<div className="mx-auto max-w-preview-max px-5 py-6">
				<div className="rounded-lg border border-border bg-card p-5 shadow-sm">
					<div className="flex items-center justify-between gap-3">
						<div>
							<h1 className="text-heading-lg font-semibold leading-tight tracking-normal text-foreground">
								Demo app preview
							</h1>
							<p className="mt-1 text-control leading-row text-muted-foreground">
								The worker exposed a local Vite app with <span className="font-mono">ao preview</span>.
							</p>
						</div>
						<span className="rounded-md bg-success/15 px-2.5 py-1 text-caption font-semibold text-success">
							Loaded
						</span>
					</div>
					<div className="mt-5 grid grid-cols-3 gap-3">
						{[
							["Routes", "12 passing"],
							["Build", "ready"],
							["Latency", "42 ms"],
						].map(([label, value]) => (
							<div key={label} className="rounded-md border border-border bg-raised p-3">
								<div className="text-caption font-medium uppercase tracking-wide text-muted-foreground">{label}</div>
								<div className="mt-1 text-subtitle font-semibold text-foreground">{value}</div>
							</div>
						))}
					</div>
					<div className="mt-5 rounded-md border border-border bg-terminal p-3 font-mono text-xs leading-row text-terminal-dim">
						<div>$ npm run dev -- --host 127.0.0.1</div>
						<div className="text-success-bright">ready in 418 ms</div>
						<div>Local: http://localhost:5173/</div>
					</div>
				</div>
			</div>
		</div>
	);
}
