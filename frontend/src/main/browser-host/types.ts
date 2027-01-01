import type {
  IpcMain,
  IpcMainInvokeEvent,
  OpenDevToolsOptions,
  Rectangle,
  Session,
  View,
  WebContents,
} from "electron";
import type { BrowserCloseFailure } from "../browser-close-diagnostics";
import type {
  BrowserAnnotationModeInput,
  BrowserAnnotationSession,
} from "../../shared/browser-annotations";
import type {
  BrowserProfileId,
  BrowserProfileUsage,
  BrowserProfileViewState,
} from "../../shared/browser-profiles";
import type { KeybindingOverrides } from "../../shared/shortcuts";
import type { RemoteTabReport } from "../../shared/remote-tab";
import type { ElementPicker } from "./element-picker";
import type { AgentBrowserDebugger, BrowserAutomationRuntime } from "./engine-contract";
import type { CredentialFiller } from "../browser-vault-fill";
import type { BrowserProfileStore } from "../browser-profile-store";
import type { BrowserHistoryStore } from "../browser-history-store";
import type { BrowserDownloadManager } from "../browser-download-manager";
import type { BrowserSiteBlock } from "../../shared/browser-site-block";
import type { UserBrowser } from "../user-browser";
import type {
  BrowserLiveSink,
  BrowserLiveState,
  BrowserRemoteInput,
  BrowserRemoteNavigation,
  BrowserRemoteTabAction,
} from "../browser-live-types";
import type { BrowserScreencast } from "../browser-screencast";
import type { BrowserRuntimeExecuteContext } from "../browser-runtime-link";
import type { NavigationUsageState } from "./navigation-usage";

export type BrowserRect = Pick<Rectangle, "x" | "y" | "width" | "height">;

export type BrowserNavState = {
  viewId: string;
  instanceId?: number;
  url: string;
  /** Destination URL of an in-flight navigation before the document commits. */
  pendingUrl?: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  isLoading: boolean;
  error?: string;
  /** The page's site refuses this browser (see browser-site-block.ts). */
  siteBlock?: BrowserSiteBlock;
};

export type BrowserTabState = {
  id: string;
  url: string;
  pendingUrl?: string;
  title: string;
  active: boolean;
  isLoading?: boolean;
  favicon?: string;
  // Whether this tab's page is currently muted (person's choice) and whether
  // it is playing sound right now. The tab strip shows a mute toggle on a tab
  // that is audible or muted, and neither on a quiet one.
  muted?: boolean;
  audible?: boolean;
  // Set when the tab shows the agent's own browser: the agent browser tab it
  // shows ("" until its viewer first reports), and whether its viewer lets a
  // person annotate the agent's page.
  remote?: { tabId: string; annotate?: boolean };
  preview?: boolean;
  // BrowserEntry.blankPopup: about:blank here is a page, not an empty tab.
  blankPopup?: boolean;
};

export type BrowserTabsState = {
  viewId: string;
  activeTabId: string;
  tabs: BrowserTabState[];
  change?: {
    kind: "opened" | "popup" | "selected" | "closed";
    tabId: string;
    tab?: BrowserTabState;
  };
};

export type BrowserFindState = {
  viewId: string;
  tabId: string;
  query: string;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
};

export type BrowserFindInput = {
  viewId: string;
  query: string;
  forward: boolean;
  newSession: boolean;
};

export type BrowserFindStopInput = {
  viewId: string;
  focusPage?: boolean;
};

/** One session's turn as the app sees it: the agent is mid-turn, and a composer can give its browser back. */
export type BrowserAgentTurn = {
  sessionId: string;
  turn: boolean;
  composer: boolean;
  /** The agent asked the person something and waits for the answer. */
  waiting?: boolean;
  /** When the person last wrote to this session. */
  userMessageAt?: string;
};

export type BrowserAgentActivityState = {
  viewId: string;
  active: boolean;
  /** A command, or "entered": a view opened this session while its agent was using the browser. */
  action: string;
  phase?: "started" | "finished";
  commandId?: string;
  tabId?: string;
  /**
   * A person has the browser; the agent waits. `holdId` names this hold so a
   * stale Give back cannot end a newer one.
   */
  personControl?: { holdId: string };
  /** The tab the agent used last in its current turn, while it thinks between commands. */
  turnTabId?: string;
  reveal?: boolean;
};

export type BrowserRuntimeState = {
	/** The daemon answered this app's hello with hello-ok. */
	connected: boolean;
	/** A handshake that should settle soon is in flight: the link just started, or an
	 *  accepted link dropped and is redialing. Not yet a disconnect worth showing. */
	connecting: boolean;
	/** The daemon refused this app's hello. Reconnecting with the same token can't help. */
	rejected: boolean;
	/** The daemon's reason for the refusal (a BROWSER_RUNTIME_* code), when it gave one. */
	rejectionCode?: string;
};

export type BrowserDevToolsState = {
  viewId: string;
  open: boolean;
  activeTabId: string;
  placement?: BrowserDevToolsPlacement;
};

export type BrowserDevToolsPlacement = "right" | "bottom" | "left" | "undocked";

export type BrowserDevToolsInput = {
  viewId: string;
  operation: "open" | "close" | "setPlacement";
  placement?: BrowserDevToolsPlacement;
};

export type InternalBrowserDevToolsOperation =
  | BrowserDevToolsInput["operation"]
  | "toggle";

export type BrowserBoundsInput = {
  viewId: string;
  revision: number;
  rect: BrowserRect;
  visible: boolean;
};

export type BrowserNavigateInput = {
  viewId: string;
  url: string;
  preview?: boolean;
};

export type BrowserHistorySuggestInput = {
  viewId: string;
  query: string;
};

export type BrowserHistoryFaviconInput = {
  viewId: string;
  url: string;
};

export type BrowserTabInput = {
  viewId: string;
  tabId: string;
};

export type BrowserMuteTabInput = {
  viewId: string;
  tabId: string;
  muted: boolean;
};

export type BrowserOpenTabInput = {
  viewId: string;
  url?: string;
  preview?: boolean;
  show?: boolean;
  // With show: loads in the sandbox page that opens, whatever tab is in front by then.
  address?: string;
};

export type BrowserShortcutInput = {
  key: string;
  control: boolean;
  meta: boolean;
  shift: boolean;
  alt: boolean;
  type: string;
  isAutoRepeat?: boolean;
};

export type BrowserShortcutAction =
  | "new-tab"
  | "reopen-tab"
  | "close-tab"
  | "focus-location"
  | "find"
  | "reload"
  | "back"
  | "forward";

export type BrowserWebContents = Pick<
  WebContents,
  | "id"
  | "canGoBack"
  | "canGoForward"
  | "capturePage"
  | "clearHistory"
  | "debugger"
  | "executeJavaScript"
  | "executeJavaScriptInIsolatedWorld"
  | "focus"
  | "findInPage"
  | "mainFrame"
  | "getTitle"
  | "getURL"
  | "getZoomFactor"
  | "goBack"
  | "goForward"
  | "isAudioMuted"
  | "isLoading"
  | "insertCSS"
  | "loadURL"
  | "on"
  | "reload"
  | "removeInsertedCSS"
  | "send"
  | "sendInputEvent"
  | "setAudioMuted"
  | "setWindowOpenHandler"
  | "stop"
  | "stopFindInPage"
> & {
  openDevTools?: (
    options?: Pick<OpenDevToolsOptions, "mode" | "activate">,
  ) => void;
  closeDevTools?: () => void;
  close?: () => void;
  isDestroyed?: () => boolean;
  isFocused?: () => boolean;
  setBackgroundThrottling?: (allowed: boolean) => void;
  isCurrentlyAudible?: () => boolean;
  session?: Pick<
    Session,
    | "on"
    | "removeListener"
    | "downloadURL"
    | "setPermissionCheckHandler"
    | "setPermissionRequestHandler"
    | "setCertificateVerifyProc"
    | "webRequest"
  >;
} & Partial<
  Pick<WebContents, "off" | "removeListener" | "listeners" | "emit" | "setZoomFactor" | "getZoomMode" | "setZoomMode" | "getOSProcessId">
>;

export type BrowserElectronSession = NonNullable<BrowserWebContents["session"]>;


export const BROWSER_NO_DRAG_CSS = `
	*,
	*::before,
	*::after {
		app-region: no-drag !important;
	}
`;

export const browserScrollbarCSS = (zoomFactor: number): string => {
  const effectiveZoom =
    Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
  const thickness = Number((8 / effectiveZoom).toFixed(3));
  return `
	::-webkit-scrollbar {
		width: ${thickness}px;
		height: ${thickness}px;
	}

	::-webkit-scrollbar-button {
		display: none;
	}

	::-webkit-scrollbar-track,
	::-webkit-scrollbar-corner {
		background: transparent;
	}

	::-webkit-scrollbar-thumb {
		border-radius: 999px;
		background: rgba(232, 232, 232, 0.72);
	}

	::-webkit-scrollbar-thumb:hover {
		background: rgba(232, 232, 232, 0.86);
	}
`;
};

export type BrowserViewLike = View & {
  webContents: BrowserWebContents;
  setBounds: (bounds: BrowserRect) => void;
  setBorderRadius?: (radius: number) => void;
  setVisible?: (visible: boolean) => void;
};

export type BrowserWindowLike = {
  contentView: {
    // With an index, re-adding a child moves it to that place in the stack.
    addChildView: (view: BrowserViewLike, index?: number) => void;
    removeChildView?: (view: BrowserViewLike) => void;
    readonly children?: readonly unknown[];
  };
  getContentBounds: () => BrowserRect;
  webContents?: WebContents;
  isDestroyed?: () => boolean;
  isFocused?: () => boolean;
  isMinimized?: () => boolean;
  isVisible?: () => boolean;
};

export type ShellLike = {
  openExternal: (url: string) => Promise<void>;
};

export type WebContentsViewConstructor = new (options: {
  webPreferences: Electron.WebPreferences;
  webContents?: WebContents;
}) => BrowserViewLike;

// Electron supplies this native guest to createWindow, but omits the internal
// field from BrowserWindowConstructorOptions in its public type declaration.
export type BrowserPopupOptions = Electron.BrowserWindowConstructorOptions & {
  webContents?: WebContents;
};

export type BrowserViewHostOptions = {
  // Whether a tab's URL is AO's own agent-browser viewer (a connected remote
  // host's): only those may report the remote page a tab shows.
  isAgentBrowserUrl?: (url: string) => boolean;
  // DevTools for an agent tab's remote page, in a window of its own (the
  // tab's own DevTools would inspect the viewer). open/toggle answer false
  // for a tab that has none.
  agentDevTools?: {
    open: (viewerUrl: string, page: string | undefined, title?: string) => boolean;
    toggle: (viewerUrl: string, page: string | undefined, title?: string) => boolean;
    close: (viewerUrl: string, page: string | undefined) => boolean;
    isOpen: (viewerUrl: string, page: string | undefined) => boolean;
    /** Whether a tab with this viewer gets the page's DevTools window (never the viewer's own). */
    handles: (viewerUrl: string) => boolean;
    closeAll: () => void;
    /** Called when a window closes or reopens after disconnect. Returns how to stop. */
    onStateChange: (listener: () => void) => () => void;
  };
  mainWindow: BrowserWindowLike;
  shellWebContents?: WebContents;
  emptyPageColor?: () => string;
  ipcMain: Pick<IpcMain, "handle" | "on" | "removeHandler" | "off">;
  shell: ShellLike;
  WebContentsView: WebContentsViewConstructor;
  annotatePreloadPath: string;
  rendererOrigin: string;
  // Platform flag for application shortcuts forwarded from each preview view
  // to the shell. Defaults to non-mac when omitted (tests).
  isMac?: boolean;
  getKeybindingOverrides?: () => KeybindingOverrides;
  isKeybindingRecording?: () => boolean;
  agentBrowserRuntime?: BrowserAutomationRuntime;
  // Fills vault credentials at the edge and scrubs filled secrets from every
  // result returned to the agent.
  credentialFiller?: CredentialFiller;
  isCloseShellTerminalShortcutEnabled?: () => boolean;
  browserProfileStore?: BrowserProfileStore;
  browserHistoryStore?: BrowserHistoryStore;
  browserDownloadManager?: BrowserDownloadManager;
  clearBrowserProfileData?: (partition: string) => Promise<void>;
  /** Open a page in the person's own browser (Chrome when installed). */
  openInUserBrowser?: (url: string) => Promise<UserBrowser>;
  /** Which browser openInUserBrowser would use, to name the action. */
  describeUserBrowser?: () => Promise<UserBrowser>;
  openSessionLink?: (url: string) => void;
  /** Sites whose shared-artifact links the panel hands to the app; production only when unset. */
  artifactViewerOrigins?: readonly string[];
  // Configures a browser partition's session before its first page exists.
  prepareBrowserPartition?: (partition: string) => void;
  routeBrowserPartition?: (partition: string, hostId: string) => Promise<void>;
  // Electron 44 removed clipboard.writeImage; main.ts adapts the async
  // ClipboardItem API to this narrow image-only writer.
  clipboard?: { writeImage(image: Electron.NativeImage): void | Promise<void> };
  // Called after a page view is appended to the window so the composition can
  // keep a raised shell (open dialog/notice) above the new view.
  onNativeViewAdded?: () => void;
  onTabCloseFailure?: (failure: BrowserCloseFailure) => void;
  // Test hook: how long a tab's initial about:blank load may take before
  // awaiting callers get a typed failure instead of hanging forever.
  entryReadyTimeoutMs?: number;
  // True when the session, or every session of its project, starts in Temporary. Asked
  // once before a session's browser is created; a failure counts as false.
  isProjectBrowserTemporary?: (sessionId: string) => Promise<boolean>;
  // Test hook: how long the agent's queue stays idle before its tab stops
  // drawing out of sight. See releaseIdleAgentTabs.
  agentIdleReleaseMs?: number;
};

export type BrowserViewHost = {
  dispose: () => Promise<void>;
  destroy: (viewId: string) => void;
  destroyAll: () => void;
  execute: (
    sessionId: string,
    action: string,
    args?: Record<string, unknown>,
    signal?: AbortSignal,
    context?: BrowserRuntimeExecuteContext,
  ) => Promise<unknown>;
  // webContents of the most recently focused browser panel (or null); the titlebar menu targets it for Edit/Reload/Zoom/DevTools.
  getLastFocusedPanelContents: () => WebContents | null;
  // The app menu's Reload for an agent tab's viewer: reloads the agent's page,
  // as the tab's toolbar Reload does. False for any other contents, which the
  // caller reloads itself.
  reloadAgentTab: (contents: Pick<WebContents, "id">) => boolean;
  /** Marks a person's own load of this panel tab (the app menu's Reload) for usage counts. */
  markPersonLoad: (contents: Pick<WebContents, "id">) => void;
  /** Toggle Chromium DevTools for the last focused AO browser panel. */
  toggleDevToolsForLastFocused: () => Promise<BrowserDevToolsState | null>;
  // Drop the remembered panel; call when the shell gains focus for a real reason so a stale panel stops absorbing menu actions.
  forgetLastFocusedPanel: () => void;
  isRendererOwned: (event: IpcMainInvokeEvent, viewId: string) => boolean;
  getProfileState: (viewId: string) => BrowserProfileViewState | null;
  refreshProfileState: (profileId: BrowserProfileId) => void;
  getProfileSwitchInfo: (
    viewId: string,
  ) => { hasNavigated: boolean; agentActive: boolean } | null;
  switchProfile: (
    viewId: string,
    profileId: BrowserProfileId | null,
  ) => Promise<BrowserProfileViewState>;
  getProfileUsage: (profileId: BrowserProfileId) => BrowserProfileUsage[];
  detachProfile: (profileId: BrowserProfileId) => Promise<void>;
  isProfileLive: (profileId: BrowserProfileId) => boolean;
  clearProfileData: (profileId: BrowserProfileId) => Promise<void>;
  // Whether browser-owned UI was the most recently used application surface.
  isLastUsedBrowser: () => boolean;
  // Whether `contents` is a page whose annotation composer may dictate right now.
  isAnnotationDictationSender: (contents: Pick<WebContents, "id">) => boolean;
  // Whether any Browser panel is on screen with a page in it.
  hasVisiblePanel: () => boolean;
	startLiveStream: (sessionId: string, streamId: number, sink: BrowserLiveSink) => Promise<BrowserLiveState>;
	stopLiveStream: (sessionId: string, streamId: number) => Promise<void>;
	stopAllLiveStreams: () => Promise<void>;
	handleRemoteInput: (sessionId: string, input: BrowserRemoteInput) => Promise<void>;
	handleRemoteNavigation: (sessionId: string, input: BrowserRemoteNavigation) => Promise<void>;
	handleRemoteTab: (sessionId: string, input: BrowserRemoteTabAction) => Promise<void>;
	openLivePreview: (sessionId: string, url: string) => Promise<void>;
};

export type TabNavCommand = "back" | "forward" | "reload" | "stop";

// The page a tab shows, as its address bar, its tab strip entry and
// Back/Forward show it.
export type TabPage = Pick<BrowserNavState, "url" | "title" | "canGoBack" | "canGoForward" | "isLoading">;

// How the panel reads and drives one tab (tabDriver).
export type TabDriver = {
  page: () => TabPage;
  // Back/Forward/Reload/Stop, from the toolbar, a shortcut or the app menu.
  nav: (command: TabNavCommand) => void;
  // An address for the tab, already checked (navigateEntry). Load options (a
  // popup's referrer and POST body) apply to the person's own tabs.
  navigate: (href: string, loadOptions?: Electron.LoadURLOptions) => Promise<BrowserNavState>;
  // Whether the tab is the one the panel shows.
  show: (shown: boolean) => void;
  close: (signal?: AbortSignal) => Promise<BrowserTabsState>;
};

export type TabZoomPolicy = "desktop-fit" | "explicit-viewport" | "user-override";

export type BrowserEntry = {
  sessionId: string;
  tabId: string;
  view: BrowserViewLike;
  picker?: ElementPicker;
  // What the agent drives this tab through (watchPersonInput).
  agentDebugger?: AgentBrowserDebugger;
  // This tab's driver (tabDriver), picked on each call: a tab is bound to an
  // agent page after it is made.
  driver: () => TabDriver;
  ready: Promise<void>;
  // A page opened this tab blank and may write into it: about:blank is its page
  // here, not AO's empty tab. Until the tab goes to an address.
  blankPopup?: boolean;
  // Stops the keepalive screencast that keeps this tab drawing while the agent
  // works on it parked offscreen (keepAgentTabPainted).
  stopKeepalive?: () => void;
  // Current debugger attachment's focus enable, pending or acknowledged.
  focusEmulation?: symbol;
  // Opened via window.open / target=_blank popup flow (may legitimately
  // redirect through about:blank or blob: URLs).
  isPopup?: boolean;
  // True when opened by the agent (openTab with forAgent=true or a popup from
  // an agent-owned opener). User-opened tabs leave this falsy and are treated
  // as "borrowed" by the REPL so closeTab detaches instead of closing them.
  openedByAgent?: boolean;
  // Shows page dialogs held for the agent natively (js-dialogs.ts); set once
  // the tab's dialogs are wired.
  releaseHeldDialogs?: () => void;
  // Zoom policy for agent-opened tabs (managed by tab-zoom.ts). Undefined for
  // user-opened / borrowed tabs so desktop-fit never touches them.
  zoomPolicy?: TabZoomPolicy;
  state: BrowserNavState;
  // Set on a tab that shows the agent's own browser: the agent browser tab it
  // shows, for life ("" until its viewer first reports).
  agentTab?: string;
  // The agent browser page this tab shows, as its viewer last reported it.
  remote?: RemoteTabReport;
  // Whether main last told its viewer to stream (show()); its reports lag.
  streaming?: boolean;
  // An agent tab not shown yet: the viewer it loads when first shown
  // (openAgentTab). Until then it has no viewer, so no socket or CDP session
  // on the agent's host.
  viewer?: string;
  // An address typed before the viewer reached the agent's browser.
  pendingRemoteURL?: string;
  // Its page as the viewers' tab lists show it: what the tab shows until its
  // own viewer reports.
  listed?: { title: string; url: string };
  // Whether the page is playing sound right now (webContents
  // "audio-state-changed"). Mute state itself is read live from the
  // webContents, so there is no second copy to keep in step.
  audible?: boolean;
  // A person is closing this agent tab (closeAgentTab): their close finishes
  // it, not its page's own report of closing meanwhile.
  closing?: boolean;
  // The newest renderer navigation that is still loading. A profile switch stops
  // in-flight loads and reloads each tab in the new profile. Until the server's
  // first response arrives, getURL() still returns the previous page, so the
  // switch reloads this URL instead of dropping the page the user asked for.
  // Compared by identity: an older, aborted load of the same URL must not clear
  // a newer one. `adopted` marks an Electron-owned popup guest whose navigation
  // is not driven by loadEntry and is cleared by webContents lifecycle events.
  pendingNavigation?: { url: string; adopted?: boolean };
  // Main-frame navigation started inside the page (clicking a link, script
  // location change, reload) before the document commits or finishes loading.
  navigatingUrl?: string;
  /** Who started this tab's navigations, for usage counts (navigation-usage.ts). */
  navigationUsage?: NavigationUsageState;
  findState: BrowserFindState & { requestId?: number };
  annotationEnabled: boolean;
  // Counts the times annotating was turned on here.
  annotationRun: number;
  // The page (annotationPageKey) the overlay was last turned on for.
  annotationPage?: string;
  annotationSessions: Map<
    string,
    { session: BrowserAnnotationSession; token: string; deliveryId: string }
  >;
  annotationTheme?: BrowserAnnotationModeInput["theme"];
  // Whether the annotation composer may offer dictation (macOS only).
  annotationDictation?: boolean;
  documentGeneration: number;
  navigationGeneration: number;
  blockedNavigationGeneration: number;
  networkCapture?: BrowserNetworkCapture;
  /** The site refuses this browser; offered to continue in the person's browser. */
  siteBlock?: BrowserSiteBlock;
  /** A Cloudflare challenge this tab is on, which may still pass by itself. */
  challenge?: { host: string; at: number; count: number; timer?: ReturnType<typeof setTimeout> };
  /** Chromium may throttle this tab's timers and frames (see syncBackgroundThrottling). */
  backgroundThrottled?: boolean;
  /** Pending timer to freeze this hidden, idle, non-localhost tab via CDP Page.setWebLifecycleState. */
  freezeTimer?: ReturnType<typeof setTimeout>;
  /** True while this tab is frozen via CDP Page.setWebLifecycleState("frozen"). */
  lifecycleFrozen?: boolean;
  /** Number of in-flight CDP Page.setWebLifecycleState commands on this tab. */
  lifecycleCommandsInFlight?: number;
  /** True when the current debugger attachment was opened by setTabLifecycleFrozen. */
  debuggerAttachedByLifecycle?: boolean;
  /** True once ensureDebugger has claimed this tab's debugger attachment. */
  debuggerClaimed?: boolean;
  favicon?: string;
  // URL of the favicon currently applied to `favicon` (fetch succeeded).
  faviconSourceUrl?: string;
  // URL of a favicon fetch currently in flight, so a duplicate event for the
  // same URL doesn't start a second fetch while one is already pending.
  faviconPendingUrl?: string;
  // Origin `favicon` was captured for, so a same-tab navigation to a new
  // origin can drop the (now-stale) favicon immediately instead of leaving
  // the previous site's icon showing until the new one finishes loading.
  faviconOrigin?: string;
  // Monotonic token incremented on each fetch or clearStaleFavicon so a
  // superseded fetch completion cannot overwrite a newer page's favicon state.
  faviconRequestToken?: number;
};

export type BrowserSessionEntry = {
  sessionId: string;
  viewId: string;
  instanceId: number;
  hostId?: string;
  previewTabId?: string;
  profileId: BrowserProfileId | null;
  profilePartition: string;
  tabs: Map<string, BrowserEntry>;
  activeTabId: string;
  // Stops the agent's tab drawing once its command queue has been idle a while
  // (releaseIdleAgentTabs).
  agentIdleTimer?: ReturnType<typeof setTimeout>;
  nextTabNumber: number;
  // Automatic mobile preview selection only owns the initial unused tab.
  // Keep this across reconnects so user-created blank tabs stay blank.
  livePreviewPending: boolean;
  bounds: BrowserRect;
  rendererBounds: BrowserRect;
  // Size the desktop panel last showed this session at. A remotely viewed
  // session keeps laying out at that size while its native view is parked.
  lastVisibleSize?: { width: number; height: number };
  zoomFactor: number;
  visible: boolean;
  layoutRevision: number;
  networkTabId?: string;
  agentBrowserCommands: number;
  lastAgentActivityTabId?: string;
  lastAgentActivityAction?: string;
  lastAgentActivityCommandId?: string;
  agentNavigatingCommands: number;
  agentPreserveShellFocus?: boolean;
  browserOperations: number;
  // Woken when no agent command or renderer operation is in flight.
  idleWaiters: Array<() => void>;
  profileSwitching: boolean;
  // Set once a switch has drained in-flight work and is replacing the tabs.
  // Until then, work admitted before the switch (an agent tab-new or tab-close)
  // may still open and close tabs; profileSwitching refuses only new work.
  profileReplacing: boolean;
  profileSwitchTargetId: BrowserProfileId | null;
  pendingAgentTabDetach?: boolean;
  // The tab agent commands act on, apart from the tab the person has in front
  // (activeTabId): selecting or opening a tab in the panel never moves it.
  // Bound to the tab in front by the agent's first command; only the agent's
  // own tab commands, or a popup its tab opens, move it after that.
  // A tab ID left here after its tab closed (IDs are never reused) makes the
  // agent's next command fall back to the tab in front and say so.
  agentTargetTabId?: string;
  // Tabs agent commands used since the session's turn last started or ended, and the latest.
  turnTabIds?: Set<string>;
  turnTabId?: string;
  // The agent's tab closed and its commands fell back to the tab in front:
  // the next result that carries a `target` reports `retargeted: true`, once.
  // `tabs` (no target) leaves it pending.
  agentRetargetPending?: boolean;
  nativeActiveTabId?: string;
  heldPage?: BrowserEntry;
  drawing?: Promise<void>;
  leaving?: Promise<void>;
  nativeFrameScoped?: boolean;
  // Agent browser pages whose tabs closed here: they are closing, so the
  // agent tab sync must not bring them back meanwhile. A page a person closed
  // (closePage) stays closed for as long as reports still list it.
  agentTabsClosed?: Map<string, { at: number; closePage: boolean }>;
  // Agent tabs are numbered apart (a1, a2, ...) and kept from agent-browser:
  // it numbers the tabs it knows t1, t2, ... and AO relies on those matching.
  agentTabNumber?: number;
  // Whether its agent tabs show a cloud viewer; kept when that viewer goes stale.
  cloudAgentViewer?: boolean;
  // A Cloud session: the person's new tabs open in the sandbox's browser.
  newTabsInCloud?: boolean;
  // New sandbox pages the person asked for that no viewer has listed yet.
  personAgentPages?: Array<{
    resolve: (entry: BrowserEntry) => void;
    reject: (error: unknown) => void;
    timer: ReturnType<typeof setTimeout>;
  }>;
  snapshotDeltaBaseline?: {
    tabId: string;
    interactive: boolean;
    selector?: string;
    ref?: string;
    revision: number;
  };
  nativeOperationQueue: Promise<void>;
  devtoolsPlacement: BrowserDevToolsPlacement;
	live?: {
		streamId: number;
		sink: BrowserLiveSink;
		screencast?: BrowserScreencast;
		tabId?: string;
		lastStateKey?: string;
	};
  // Bounded browser diagnostics exposed only through an explicit errors query.
  signals: {
    entries: BrowserSignalEntry[];
  };
  devtools?: {
    contents: BrowserWebContents;
    placement: BrowserDevToolsPlacement;
    nativeCloseForReopen?: boolean;
    targetTabId: string;
    desiredTabId: string;
    retargetGeneration: number;
    retargetQueue: Promise<void>;
    revealRequested: boolean;
  };
};

export type BrowserLogEntry = {
  level: string;
  message: string;
  source?: string;
  line?: number;
  timestamp: string;
};

// Text only — never a request/response body, matching the existing on-demand
// network capture's privacy stance (see MAX_NETWORK_REQUESTS below).
export type BrowserSignalEntry = {
  kind: "console-error" | "network-failure" | "site-blocked";
  message: string;
  timestamp: string;
};

export type BrowserNetworkRequest = {
  id: string;
  method: string;
  url: string;
  resourceType?: string;
  startedAt: string;
  status?: number;
  statusText?: string;
  mimeType?: string;
  durationMs?: number;
  failed?: boolean;
  canceled?: boolean;
  errorText?: string;
  fromCache?: boolean;
  fromServiceWorker?: boolean;
  redirectedTo?: string;
  requestHeaders?: Record<string, string>;
  responseHeaders?: Record<string, string>;
};

export type InternalBrowserNetworkRequest = BrowserNetworkRequest & {
  protocolRequestId: string;
  startedMonotonic?: number;
};

export type BrowserNetworkCapture = {
  active: boolean;
  tabId: string;
  startedAt: string;
  expiresAt: string;
  stoppedAt?: string;
  stopReason?: string;
  maxEntries: number;
  nextSequence: number;
  requests: InternalBrowserNetworkRequest[];
  byRequestId: Map<string, InternalBrowserNetworkRequest>;
  timer?: ReturnType<typeof setTimeout>;
};

// Hidden targets still need a real viewport for screenshots, responsive
// layout, scrolling, and pointer automation before the panel is first shown.
export const OFFSCREEN_BOUNDS: BrowserRect = {
  x: -10_000,
  y: -10_000,
  width: 1280,
  height: 720,
};
// Must match `--radius-lg` (tokens.css, 0.625rem = 10px) — `.browser-panel`'s own
// `rounded-lg` corner. The native view isn't a DOM node, so CSS never clips it;
// this is the only thing rounding its corners. A mismatch here leaves a sliver of
// the page's own background peeking past the DOM panel's rounded corner curve.
export const BROWSER_VIEW_BORDER_RADIUS = 10;
export const DEFAULT_NETWORK_CAPTURE_SECONDS = 60;
export const MAX_NETWORK_CAPTURE_SECONDS = 300;
export const MAX_NETWORK_REQUESTS = 200;
// Keep a bounded, metadata-only history for explicit errors queries. Browser
// failures must never be pushed into an agent's live conversation on their own.
export const MAX_BROWSER_SIGNALS = MAX_NETWORK_REQUESTS;
export const MAX_BROWSER_SIGNAL_BYTES = 16 * 1024;
export const FAVICON_SIZE = 32;
export const MAX_FAVICON_BYTES = 256 * 1024;
export const FAVICON_REQUEST_TIMEOUT_MS = 5_000;
export const DEFAULT_NATIVE_DEVTOOLS_PLACEMENT: BrowserDevToolsPlacement = "right";
export const MAX_EXTERNAL_TEXT_BYTES = 1 << 20;
// Popup activation happens only after an already-warm automation session has
// dispatched an action. It must never inherit agent-browser's 60 second command
// timeout and hold every later command behind the per-session queue.
export const POPUP_TARGET_SYNC_TIMEOUT_MS = 5_000;
// Annotation submit must never feel laggy: capture is best-effort and bounded
// so a slow/hung capturePage() can't delay the send past this ceiling.
export const ANNOTATION_SNAPSHOT_TIMEOUT_MS = 200;
export const MAX_SCREENSHOT_BYTES = 5 << 20;
// A native screenshot may time out while the hidden WebContentsView remains
// capturable through Electron. Keep this fallback bounded and cancelable.
export const SCREENSHOT_FALLBACK_TIMEOUT_MS = 5_000;
// Caps the longest edge so the encoded image stays small and matches Claude
// vision's effective resolution — larger just costs more tokens for no gain.
export const ANNOTATION_SNAPSHOT_MAX_DIMENSION = 1568;
export const UNTRUSTED_BEGIN = "<<<BEGIN UNTRUSTED EXTERNAL CONTENT>>>";
export const UNTRUSTED_END = "<<<END UNTRUSTED EXTERNAL CONTENT>>>";
// Browser targets are shared with session automation after navigation. Keep
// local files out of this surface even when navigation starts in the human
// address bar; workspace files arrive through the daemon's confined HTTP
// preview origin instead.
export const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
export const TEMPORARY_BROWSER_PARTITION_PREFIX = "persist:ao-browser-temporary-";
// A Cloudflare check usually passes by itself within a few seconds. Offer to
// continue elsewhere only when it is still up after this long, or repeats.
export const SITE_CHALLENGE_GRACE_MS = 10_000;
export const SITE_CHALLENGE_LOOP_MS = 60_000;
// A confirmed profile switch refuses new agent commands and waits for the
// in-flight ones (and stopped page loads) to finish. Agent commands can run for
// up to 60s, so without a cap the switch would hang and block every other agent
// command that long. After this, it fails with "still busy" and the user retries.
export const PROFILE_SWITCH_SETTLE_MS = 10_000;
// A remote session's previews show on AO's own preview origins (remote-proxy.ts).
export const REMOTE_PREVIEW_URL = /^https:\/\/ao-preview-[0-9a-f]{32}\.localhost(?::\d+)?\//;


// Tab readiness bounds the initial about:blank load every tab performs: CDP
// commands await it, so a load that never settles would wedge the session's
// entire command queue (#5369 wedge family). The default sits above the 55s
// wait-action ceiling, so only a genuinely stuck load trips it.
export const DEFAULT_ENTRY_READY_TIMEOUT_MS = 60_000;
export const LINK_INPUT_WINDOW_MS = 1_000;
const LINK_POINTER_TYPES: ReadonlySet<string> = new Set(["mouseUp", "gestureTap", "touchEnd"]);
const LINK_KEY_TYPES: ReadonlySet<string> = new Set(["rawKeyDown", "keyDown"]);
export function isLinkInput(input: { type: string; key?: string }): boolean {
  return LINK_POINTER_TYPES.has(input.type) || (LINK_KEY_TYPES.has(input.type) && (input.key === "Enter" || input.key === " "));
}
// A tab drawing out of sight is a page that never throttles: once the agent
// has sent nothing for this long, its tab stops drawing until the next command.
// How long an agent command waits for a person to give the browser back. The
// daemon must allow more than this plus the longest script (browserCommandBudget).
export const PERSON_CONTROL_WAIT_MS = 6 * 60_000;
export const DEFAULT_AGENT_IDLE_RELEASE_MS = 15_000;
// A screencast keeps Chromium drawing a view parked outside the window, so CDP
// screenshots of it stay fresh. At this size and rate it delivers next to
// nothing (no frames at all in the spike); it only has to be running.
export const AGENT_KEEPALIVE_SCREENCAST = {
  format: "jpeg",
  quality: 1,
  maxWidth: 32,
  maxHeight: 32,
  everyNthFrame: 60,
};


export const ACT_VERBS = new Set([
  "click",
  "dblclick",
  "focus",
  "hover",
  "fill",
  "type",
  "check",
  "uncheck",
]);

export type ActionPostcondition = {
  kind: "url" | "text" | "dialog" | "navigation" | "dom-change";
  value?: string;
  timeoutMs: number;
};

export type ActionNativeRunner = (
  action: string,
  args?: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<Record<string, unknown>>;

export const ACTION_POSTCONDITION_POLL_INTERVAL_MS = 200;
export const ACTION_OBSERVATION_DEADLINE = Symbol("action-observation-deadline");


export type SnapshotDelta =
  | { kind: "full"; revision: number; text: string; refs: unknown }
  | { kind: "unchanged"; revision: number; baseRevision: number }
  | {
      kind: "delta";
      revision: number;
      baseRevision: number;
      changes: unknown[];
      unifiedDiff?: string;
      treeChange?: unknown;
    };

// Curved pointer movement needs painted frames: an offscreen panel would take
// the command to the request deadline instead of failing with something the
// agent can act on.
