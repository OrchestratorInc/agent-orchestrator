import { describePanelApprovalTarget } from "./browser-approval-panel";
import {
  APPROVAL_DISARM_PRESS_SCRIPT,
  APPROVAL_FOCUS_SCRIPT,
  approvalArmPressScript,
} from "../shared/browser-approval-describe";
import {
  sanitizeBrowserTitle,
  sanitizeBrowserURL,
  sanitizeURLsInText,
} from "../shared/browser-sanitize";
import type {
  IpcMain,
  IpcMainEvent,
  IpcMainInvokeEvent,
  NativeImage,
  Rectangle,
  Session,
  View,
  WebContents,
  OpenDevToolsOptions,
} from "electron";
import { nativeImage } from "electron";
import { createHash, randomUUID } from "node:crypto";
import type { BrowserCloseFailure } from "./browser-close-diagnostics";
import type {
  BrowserAnnotationCancelPayload,
  BrowserAnnotationActionInput,
  BrowserAnnotationCompleteInput,
  BrowserAnnotationContext,
  BrowserAnnotationDiscardInput,
  BrowserAnnotationModeInput,
  BrowserAnnotationPageCancelPayload,
  BrowserAnnotationPageSubmitPayload,
  BrowserAnnotationSession,
  BrowserAnnotationSnapshot,
  BrowserAnnotationStatePayload,
  BrowserAnnotationSubmitPayload,
} from "../shared/browser-annotations";
import { createBrowserAnnotationSession } from "../shared/browser-annotations";
import {
  browserProfilePartition,
  isValidBrowserProfileSessionId,
  normalizeBrowserProfileId,
  type BrowserProfileId,
  type BrowserProfileViewState,
  type BrowserProfileUsage,
} from "../shared/browser-profiles";
import { attachAppShortcuts } from "./app-shortcuts";
import { APP_SHORTCUT_PRESSED_CHANNEL } from "../shared/shortcuts";
import type {
  AppShortcutId,
  KeybindingOverrides,
  ShortcutChord,
} from "../shared/shortcuts";
import type { AgentBrowserRuntime } from "./agent-browser-runtime";
import type { CredentialFiller } from "./browser-vault-fill";
import type {
  AgentBrowserTarget,
  AgentBrowserTargetProvider,
} from "./agent-browser-cdp-bridge";
import type { BrowserProfileStore } from "./browser-profile-store";
import type { BrowserHistoryStore } from "./browser-history-store";
import type { BrowserDownloadManager } from "./browser-download-manager";
import type { BrowserDownloadActionInput } from "../shared/browser-downloads";
import { matchInstruction } from "./browser-act-matcher";
import { trustPreviewCertificate } from "./preview-certificate";
import { REMOTE_TAB_REPORT, parseRemoteTabReport, type RemoteTabReport } from "../shared/remote-tab";
import type { ActCandidate } from "./browser-act-matcher";
import { BrowserScreencast } from "./browser-screencast";
import { MAX_BROWSER_VIEWPORT, resolveBrowserViewport } from "../shared/browser-device-presets";
import {
  BrowserRecording,
  DEFAULT_RECORDING_FPS,
  DEFAULT_RECORDING_MAX_SECONDS,
  MAX_RECORDING_BYTES,
  MAX_RECORDING_FPS,
  MAX_RECORDING_MAX_SECONDS,
  type BrowserRecordingResult,
  type BrowserRecordingStopReason,
  type BrowserRecordingStore,
  type CreateBrowserRecordingEncoder,
} from "./browser-recording";
import { type BrowserSiteBlock, canOpenInUserBrowser, classifySiteResponse, isLoopbackHost } from "../shared/browser-site-block";
import type { UserBrowser } from "./user-browser";
import type {
	BrowserLiveSink,
	BrowserLiveState,
	BrowserRemoteInput,
	BrowserRemoteNavigation,
	BrowserRemoteTabAction,
} from "./browser-live-types";

function isValidAnnotationContext(
  value: unknown,
): value is BrowserAnnotationContext {
  if (typeof value !== "object" || value === null) return false;
  const context = value as {
    url?: unknown;
    tag?: unknown;
    classes?: unknown;
    selector?: unknown;
    size?: unknown;
    computedStyle?: unknown;
  };
  if (typeof context.url !== "string") return false;
  if (typeof context.tag !== "string") return false;
  if (!Array.isArray(context.classes)) return false;
  if (typeof context.selector !== "string") return false;
  if (typeof context.size !== "object" || context.size === null) return false;
  const size = context.size as { width?: unknown; height?: unknown };
  if (typeof size.width !== "number" || typeof size.height !== "number")
    return false;
  if (
    typeof context.computedStyle !== "object" ||
    context.computedStyle === null
  )
    return false;
  return true;
}

function isValidAnnotationSession(
  value: unknown,
): value is BrowserAnnotationSession {
  if (!value || typeof value !== "object") return false;
  const session = value as Partial<BrowserAnnotationSession>;
  if (
    session.version !== 1 ||
    !session.page ||
    typeof session.page.url !== "string"
  )
    return false;
  if (
    !Array.isArray(session.annotations) ||
    !Array.isArray(session.screenshots)
  )
    return false;
  return session.annotations.every((annotation) =>
    Boolean(
      annotation &&
      typeof annotation.id === "string" &&
      typeof annotation.number === "number" &&
      (annotation.kind === "comment" || annotation.kind === "adjustment") &&
      typeof annotation.body === "string" &&
      annotation.target &&
      isValidAnnotationContext(annotation.target.context) &&
      Array.isArray(annotation.adjustments),
    ),
  );
}

export type BrowserRect = Pick<Rectangle, "x" | "y" | "width" | "height">;

export type BrowserNavState = {
  viewId: string;
  url: string;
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
  title: string;
  active: boolean;
  favicon?: string;
  // Whether this tab's page is currently muted (person's choice) and whether
  // it is playing sound right now. The tab strip shows a mute toggle on a tab
  // that is audible or muted, and neither on a quiet one.
  muted?: boolean;
  audible?: boolean;
  // Set when the tab shows the agent's own browser: the agent browser tab it
  // shows ("" until its viewer first reports).
  remote?: { tabId: string };
  preview?: boolean;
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

export type BrowserAgentActivityState = {
  viewId: string;
  active: boolean;
  action: string;
  phase?: "started" | "finished";
  commandId?: string;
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

type InternalBrowserDevToolsOperation =
  | BrowserDevToolsInput["operation"]
  | "toggle";

type BrowserBoundsInput = {
  viewId: string;
  revision: number;
  rect: BrowserRect;
  visible: boolean;
  // Measured in the session's own Browser window rather than the app window.
  surface?: "window";
};

type BrowserNavigateInput = {
  viewId: string;
  url: string;
  preview?: boolean;
};

type BrowserHistorySuggestInput = {
  viewId: string;
  query: string;
};

type BrowserHistoryFaviconInput = {
  viewId: string;
  url: string;
};

type BrowserTabInput = {
  viewId: string;
  tabId: string;
};

type BrowserMuteTabInput = {
  viewId: string;
  tabId: string;
  muted: boolean;
};

type BrowserOpenTabInput = {
  viewId: string;
  url?: string;
  preview?: boolean;
};

type BrowserShortcutInput = {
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

export function browserShortcutAction(
  input: BrowserShortcutInput,
  isMac: boolean,
): BrowserShortcutAction | null {
  // Page history, not AO's route history: ⌘[ / ⌘] on macOS, Alt+←/→ elsewhere.
  if (!input.shift) {
    if (isMac && input.meta && !input.control && !input.alt) {
      if (input.key === "[") return "back";
      if (input.key === "]") return "forward";
    }
    if (!isMac && input.alt && !input.control && !input.meta) {
      if (input.key === "ArrowLeft") return "back";
      if (input.key === "ArrowRight") return "forward";
    }
  }
  const primaryModifier = isMac
    ? input.meta && !input.control
    : input.control && !input.meta;
  if (primaryModifier && !input.alt) {
    if (input.shift)
      return input.key.toLowerCase() === "t" ? "reopen-tab" : null;
    switch (input.key.toLowerCase()) {
      case "t":
        return "new-tab";
      case "w":
        return "close-tab";
      case "l":
        return "focus-location";
      case "f":
        return "find";
      case "r":
        return "reload";
    }
  }
  return null;
}

export function shouldHandleAppShortcutInBrowserContext(
  id: AppShortcutId,
  chord: ShortcutChord,
  isMac: boolean,
): boolean {
  if (id === "find-in-chat" || id === "add-selection-to-chat") return false;
  if (id === "new-shell-terminal" || id === "close-shell-terminal" || id === "split-shell-terminal" || id === "split-shell-terminal-down")
    return false;
  // Dictation types into the chat composer, never a page.
  if (id === "dictate") return false;
  return (
    browserShortcutAction(
      {
        key: chord.key,
        control: chord.ctrl,
        meta: chord.meta,
        shift: chord.shift,
        alt: chord.alt,
        type: "keyDown",
      },
      isMac,
    ) === null
  );
}

// Isolated world for the approval gate's element read; page scripts cannot
// patch the DOM APIs it uses.
const APPROVAL_DESCRIBE_WORLD_ID = 1013;

// Input actions the approval binding (tab, document, element) is checked for.
// type is bound because a typed line break presses Enter in the field.
const APPROVAL_BOUND_ACTIONS = new Set(["click", "dblclick", "press", "type"]);

type ApprovalBinding = { tabId: string; document: number; ref?: string; focus?: string };

// The optional element crop in an approval prompt never holds up a command.
const APPROVAL_CAPTURE_TIMEOUT_MS = 2_000;

/** The daemon's record of what the user approved, if this action was gated. */
function parseApprovalBinding(value: unknown): ApprovalBinding | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { tabId, document, ref } = value as Record<string, unknown>;
  if (typeof tabId !== "string" || typeof document !== "number") {
    // A binding the runtime cannot read must not be ignored.
    return { tabId: "", document: -1 };
  }
  const focus = (value as Record<string, unknown>).focus;
  return {
    tabId,
    document,
    ...(typeof ref === "string" && ref ? { ref: ref.replace(/^@/, "") } : {}),
    ...(typeof focus === "string" && focus ? { focus } : {}),
  };
}

type BrowserWebContents = Pick<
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
};

type BrowserElectronSession = NonNullable<BrowserWebContents["session"]>;

function canWriteBrowserClipboard(
  webContents: Pick<WebContents, "getURL"> | null,
  permission: string,
  requestingUrl: string | undefined,
  isMainFrame: boolean,
): boolean {
  if (
    permission !== "clipboard-sanitized-write" ||
    !webContents ||
    !requestingUrl ||
    !isMainFrame
  )
    return false;
  try {
    const activeUrl = new URL(webContents.getURL());
    const requestedUrl = new URL(requestingUrl);
    return (
      (requestedUrl.protocol === "http:" ||
        requestedUrl.protocol === "https:") &&
      requestedUrl.origin === activeUrl.origin
    );
  } catch {
    return false;
  }
}

// Web pages may declare `app-region: drag` for their own Electron desktop
// builds (Linear does). Chrome ignores it, but Electron turns those areas of
// the embedded view into AO window-drag regions that never receive wheel,
// click, or scrollbar input. A user-origin !important rule outranks the page's
// author rules, inline styles included.
const BROWSER_NO_DRAG_CSS = `
	*,
	*::before,
	*::after {
		app-region: no-drag !important;
	}
`;

const browserScrollbarCSS = (zoomFactor: number): string => {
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

type BrowserViewLike = View & {
  webContents: BrowserWebContents;
  setBounds: (bounds: BrowserRect) => void;
  setBorderRadius?: (radius: number) => void;
  setVisible?: (visible: boolean) => void;
};

type BrowserWindowLike = {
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

/**
 * A separate OS window a session's Browser panel was moved into. Its page views
 * live in this window's content view instead of the app window's until it is
 * released.
 */
export type BrowserSessionWindow = BrowserWindowLike & {
  /** Keep the window's raised shell above a page view just added to it. */
  onNativeViewAdded?: () => void;
};

type ShellLike = {
  openExternal: (url: string) => Promise<void>;
};

type WebContentsViewConstructor = new (options: {
  webPreferences: Electron.WebPreferences;
  webContents?: WebContents;
}) => BrowserViewLike;

// Electron supplies this native guest to createWindow, but omits the internal
// field from BrowserWindowConstructorOptions in its public type declaration.
type BrowserPopupOptions = Electron.BrowserWindowConstructorOptions & {
  webContents?: WebContents;
};

export type BrowserViewHostOptions = {
  // Whether a tab's URL is AO's own agent-browser viewer (a connected remote
  // host's): only those may report the remote page a tab shows.
  isAgentBrowserUrl?: (url: string) => boolean;
  mainWindow: BrowserWindowLike;
  shellWebContents?: WebContents;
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
  agentBrowserRuntime?: AgentBrowserRuntime;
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
  // Close a session's separate window (its session closed, or a recording
  // that opened it stopped). Its views come back through releaseWindow.
  closeSessionWindow?: (viewId: string) => void;
  // Ask the app shell to open a session's separate window, for a recording.
  // Without it, a recording captures the page off screen instead.
  requestSessionWindow?: (viewId: string, sessionId: string) => void;
  // Size a session's open window for a recording's viewport, or (null) give
  // it back its own size and let the person resize it again.
  fitSessionWindow?: (viewId: string, viewport: { width: number; height: number } | null) => void;
  // The largest page a session's window on this screen shows. A page draws
  // only as large as its window, so a recording is never bigger than this.
  sessionWindowMaxSize?: () => { width: number; height: number } | undefined;
  // How long a recording waits for its window to open before recording off
  // screen instead.
  recordingWindowTimeoutMs?: number;
  // `ao browser record`: where finished recordings wait to be read back, and
  // how a recording's video is encoded. Without it, recording is unavailable.
  recording?: {
    store: BrowserRecordingStore;
    createEncoder: CreateBrowserRecordingEncoder;
  };
  // Test hook: how long a tab's initial about:blank load may take before
  // awaiting callers get a typed failure instead of hanging forever.
  entryReadyTimeoutMs?: number;
  // Test hook: how long a never-shown agent tab is put on screen (1px at the
  // window edge) before it is parked offscreen. See keepAgentTabPainted.
  agentTabPrimeMs?: number;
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
  ) => Promise<unknown>;
  // webContents of the most recently focused browser panel (or null); the titlebar menu targets it for Edit/Reload/Zoom/DevTools.
  getLastFocusedPanelContents: () => WebContents | null;
  // The app menu's Reload for an agent tab's viewer: reloads the agent's page,
  // as the tab's toolbar Reload does. False for any other contents, which the
  // caller reloads itself.
  reloadAgentTab: (contents: Pick<WebContents, "id">) => boolean;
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
  // Whether any Browser panel is on screen with a page in it.
  hasVisiblePanel: () => boolean;
  /** Whether a session's panel exists and could move into a separate window. */
  canAttachWindow: (viewId: string) => boolean;
  /**
   * Move a session's page views into a separate window. They stay parked
   * offscreen until its renderer reports bounds measured in that window.
   */
  attachWindow: (viewId: string, window: BrowserSessionWindow) => boolean;
  /** Move a session's page views back into the app window. */
  releaseWindow: (viewId: string) => void;
  /** The viewport a recording is opening this session's window for, if any. */
  recordingWindowSize: (viewId: string) => { width: number; height: number } | undefined;
  // Refresh the live page after raising the transparent shell for an overlay.
  // Hide immediately, then restore visibility with the bounds nudge on the next
  // tick — a same-turn hide/show can coalesce into a no-op on macOS and leave
  // the page blank for the whole overlay lifetime.
  refreshLastFocusedPanelSurface: () => void;
	startLiveStream: (sessionId: string, streamId: number, sink: BrowserLiveSink) => Promise<BrowserLiveState>;
	stopLiveStream: (sessionId: string, streamId: number) => Promise<void>;
	stopAllLiveStreams: () => Promise<void>;
	handleRemoteInput: (sessionId: string, input: BrowserRemoteInput) => Promise<void>;
	handleRemoteNavigation: (sessionId: string, input: BrowserRemoteNavigation) => Promise<void>;
	handleRemoteTab: (sessionId: string, input: BrowserRemoteTabAction) => Promise<void>;
	openLivePreview: (sessionId: string, url: string) => Promise<void>;
};

type TabNavCommand = "back" | "forward" | "reload" | "stop";

// The page a tab shows, as its address bar, its tab strip entry and
// Back/Forward show it.
type TabPage = Pick<BrowserNavState, "url" | "title" | "canGoBack" | "canGoForward" | "isLoading">;

// How the panel reads and drives one tab (tabDriver).
type TabDriver = {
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

type BrowserEntry = {
  sessionId: string;
  tabId: string;
  view: BrowserViewLike;
  // This tab's driver (tabDriver), picked on each call: a tab is bound to an
  // agent page after it is made.
  driver: () => TabDriver;
  ready: Promise<void>;
  // Drawn on screen at least once. Chromium routes CDP input to a view only
  // after that, so an agent tab that never was is shown briefly first.
  painted?: boolean;
  // Stops the keepalive screencast that keeps this tab drawing while the agent
  // works on it parked offscreen (keepAgentTabPainted).
  stopKeepalive?: () => void;
  // Focus emulation is on (emulateAgentFocus); releaseAgentTab turns it off.
  focusEmulated?: boolean;
  state: BrowserNavState;
  // Set on a tab that shows the agent's own browser: the agent browser tab it
  // shows, for life ("" until its viewer first reports).
  agentTab?: string;
  // The agent browser page this tab shows, as its viewer last reported it.
  remote?: RemoteTabReport;
  // An agent tab not shown yet: the viewer it loads when first shown
  // (openAgentTab). Until then it has no viewer, so no socket or CDP session
  // on the agent's host.
  viewer?: string;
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
  // a newer one.
  pendingNavigation?: { url: string };
  findState: BrowserFindState & { requestId?: number };
  annotationEnabled: boolean;
  annotationSessions: Map<
    string,
    { session: BrowserAnnotationSession; token: string }
  >;
  annotationTheme?: BrowserAnnotationModeInput["theme"];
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
};

type BrowserSessionEntry = {
  sessionId: string;
  viewId: string;
  hostId?: string;
  previewTabId?: string;
  profileId: BrowserProfileId | null;
  profilePartition: string;
  tabs: Map<string, BrowserEntry>;
  activeTabId: string;
  // Stops the agent's tab drawing once its command queue has been idle a while
  // (releaseIdleAgentTabs).
  agentIdleTimer?: ReturnType<typeof setTimeout>;
  // The never-drawn agent tab being primed (keepAgentTabPainted): a
  // selection during those moments parks it, so it cannot cover the tab the
  // person picked.
  primingTabId?: string;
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
  browserOperations: number;
  // Woken when no agent command or renderer operation is in flight.
  idleWaiters: Array<() => void>;
  profileSwitching: boolean;
  // Set once a switch has drained in-flight work and is replacing the tabs.
  // Until then, work admitted before the switch (an agent tab-new or tab-close)
  // may still open and close tabs; profileSwitching refuses only new work.
  profileReplacing: boolean;
  profileSwitchTargetId: BrowserProfileId | null;
  // The tab agent commands act on, apart from the tab the person has in front
  // (activeTabId): selecting or opening a tab in the panel never moves it.
  // Bound to the tab in front by the agent's first command; only the agent's
  // own tab commands, or a popup its tab opens, move it after that.
  // A tab ID left here after its tab closed (IDs are never reused) makes the
  // agent's next command fall back to the tab in front and say so.
  agentTargetTabId?: string;
  // Set while the agent's own `tab new` runs: the tab it creates opens behind
  // the person's tab and becomes the agent's.
  agentOpeningTab?: boolean;
  // The agent's tab closed and its commands fell back to the tab in front:
  // the next result that carries a `target` reports `retargeted: true`, once.
  // `tabs` (no target) leaves it pending.
  agentRetargetPending?: boolean;
  nativeActiveTabId?: string;
  // Agent browser pages whose tabs closed here: they are closing, so the
  // agent tab sync must not bring them back meanwhile. A page a person closed
  // (closePage) stays closed for as long as reports still list it.
  agentTabsClosed?: Map<string, { at: number; closePage: boolean }>;
  // Agent tabs are numbered apart (a1, a2, ...) and kept from agent-browser:
  // it numbers the tabs it knows t1, t2, ... and AO relies on those matching.
  agentTabNumber?: number;
  snapshotDeltaBaseline?: {
    tabId: string;
    interactive: boolean;
    revision: number;
  };
  nativeOperationQueue: Promise<void>;
  devtoolsPlacement: BrowserDevToolsPlacement;
	// The page's frame capture. Its consumers are the phone's live view (streamId
	// and sink) and an `ao browser record` recording; it runs while either does.
	live?: {
		streamId?: number;
		sink?: BrowserLiveSink;
		recording?: BrowserRecording;
		screencast?: BrowserScreencast;
		tabId?: string;
		lastStateKey?: string;
	};
  // Bounded browser diagnostics exposed only through an explicit errors query.
  signals: {
    entries: BrowserSignalEntry[];
  };
  // The separate window this session's Browser panel shows in, if any.
  window?: BrowserSessionWindow;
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

type BrowserLogEntry = {
  level: string;
  message: string;
  source?: string;
  line?: number;
  timestamp: string;
};

// Text only — never a request/response body, matching the existing on-demand
// network capture's privacy stance (see MAX_NETWORK_REQUESTS below).
type BrowserSignalEntry = {
  kind: "console-error" | "network-failure" | "site-blocked";
  message: string;
  timestamp: string;
};

type BrowserNetworkRequest = {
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

type InternalBrowserNetworkRequest = BrowserNetworkRequest & {
  protocolRequestId: string;
  startedMonotonic?: number;
};

type BrowserNetworkCapture = {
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
const OFFSCREEN_BOUNDS: BrowserRect = {
  x: -10_000,
  y: -10_000,
  width: 1280,
  height: 720,
};
// Must match `--radius-lg` (tokens.css, 0.625rem = 10px) — `.browser-panel`'s own
// `rounded-lg` corner. The native view isn't a DOM node, so CSS never clips it;
// this is the only thing rounding its corners. A mismatch here leaves a sliver of
// the page's own background peeking past the DOM panel's rounded corner curve.
const BROWSER_VIEW_BORDER_RADIUS = 10;
const DEFAULT_NETWORK_CAPTURE_SECONDS = 60;
const MAX_NETWORK_CAPTURE_SECONDS = 300;
const MAX_NETWORK_REQUESTS = 200;
// Keep a bounded, metadata-only history for explicit errors queries. Browser
// failures must never be pushed into an agent's live conversation on their own.
const MAX_BROWSER_SIGNALS = MAX_NETWORK_REQUESTS;
const MAX_BROWSER_SIGNAL_BYTES = 16 * 1024;
const FAVICON_SIZE = 32;
const MAX_FAVICON_BYTES = 256 * 1024;
const FAVICON_REQUEST_TIMEOUT_MS = 5_000;
const DEFAULT_NATIVE_DEVTOOLS_PLACEMENT: BrowserDevToolsPlacement = "right";
const MAX_EXTERNAL_TEXT_BYTES = 1 << 20;
// Popup activation happens only after an already-warm automation session has
// dispatched an action. It must never inherit agent-browser's 60 second command
// timeout and hold every later command behind the per-session queue.
const POPUP_TARGET_SYNC_TIMEOUT_MS = 5_000;
// Annotation submit must never feel laggy: capture is best-effort and bounded
// so a slow/hung capturePage() can't delay the send past this ceiling.
const ANNOTATION_SNAPSHOT_TIMEOUT_MS = 200;
const MAX_SCREENSHOT_BYTES = 5 << 20;
// A native screenshot may time out while the hidden WebContentsView remains
// capturable through Electron. Keep this fallback bounded and cancelable.
const SCREENSHOT_FALLBACK_TIMEOUT_MS = 5_000;
// Caps the longest edge so the encoded image stays small and matches Claude
// vision's effective resolution — larger just costs more tokens for no gain.
const ANNOTATION_SNAPSHOT_MAX_DIMENSION = 1568;
const UNTRUSTED_BEGIN = "<<<BEGIN UNTRUSTED EXTERNAL CONTENT>>>";
const UNTRUSTED_END = "<<<END UNTRUSTED EXTERNAL CONTENT>>>";
// Browser targets are shared with session automation after navigation. Keep
// local files out of this surface even when navigation starts in the human
// address bar; workspace files arrive through the daemon's confined HTTP
// preview origin instead.
const ALLOWED_PROTOCOLS = new Set(["http:", "https:"]);
const TEMPORARY_BROWSER_PARTITION_PREFIX = "persist:ao-browser-temporary-";
// A Cloudflare check usually passes by itself within a few seconds. Offer to
// continue elsewhere only when it is still up after this long, or repeats.
const SITE_CHALLENGE_GRACE_MS = 10_000;
const SITE_CHALLENGE_LOOP_MS = 60_000;
// A confirmed profile switch refuses new agent commands and waits for the
// in-flight ones (and stopped page loads) to finish. Agent commands can run for
// up to 60s, so without a cap the switch would hang and block every other agent
// command that long. After this, it fails with "still busy" and the user retries.
const PROFILE_SWITCH_SETTLE_MS = 10_000;
// A remote session's previews show on AO's own preview origins (remote-proxy.ts).
const REMOTE_PREVIEW_URL = /^https:\/\/ao-preview-[0-9a-f]{32}\.localhost(?::\d+)?\//;

function isPreviewPage(url: string, hostId?: string): boolean {
  if (REMOTE_PREVIEW_URL.test(url)) return true;
  if (!hostId) return false;
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

function previewTab(session: BrowserSessionEntry): BrowserEntry | undefined {
  const tab = session.previewTabId ? session.tabs.get(session.previewTabId) : undefined;
  if (!tab || tab.agentTab !== undefined) return undefined;
  return isPreviewPage(tab.view.webContents.getURL(), session.hostId) ? tab : undefined;
}

function temporaryBrowserPartition(): string {
  return `${TEMPORARY_BROWSER_PARTITION_PREFIX}${randomUUID()}`;
}

export function remoteHostOfBrowserSession(sessionId: string): string | undefined {
  const ref = sessionId.startsWith("remote:") ? sessionId.slice("remote:".length) : "";
  const separator = ref.indexOf(":");
  if (separator <= 0) return undefined;
  try {
    return decodeURIComponent(ref.slice(0, separator));
  } catch {
    return undefined;
  }
}

export function sessionBrowserPartition(profileId: BrowserProfileId | null, hostId?: string): string {
  if (!profileId) return temporaryBrowserPartition();
  const partition = browserProfilePartition(profileId);
  return hostId ? `${partition}-host-${createHash("sha256").update(hostId).digest("hex").slice(0, 32)}` : partition;
}

function isTemporaryBrowserPartition(partition: string): boolean {
  return partition.startsWith(TEMPORARY_BROWSER_PARTITION_PREFIX);
}
export function normalizeBrowserURL(input: string): URL {
  const raw = input.trim();
  if (raw === "") {
    throw new Error("URL is required");
  }
  const candidate = withDefaultScheme(raw);
  const url = new URL(candidate);
  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    throw new Error(`Unsupported browser URL scheme: ${url.protocol}`);
  }
  return url;
}

export function isAllowedBrowserURL(
  input: string,
  rendererOrigin?: string,
): boolean {
  try {
    const url = normalizeBrowserURL(input);
    if (rendererOrigin && url.origin === rendererOrigin) return false;
    return true;
  } catch {
    return false;
  }
}

export function clampBoundsToWindow(
  rect: BrowserRect,
  windowBounds: Pick<BrowserRect, "width" | "height">,
): BrowserRect {
  const rounded = {
    x: Math.round(rect.x),
    y: Math.round(rect.y),
    width: Math.max(0, Math.round(rect.width)),
    height: Math.max(0, Math.round(rect.height)),
  };
  const maxX = Math.max(0, Math.round(windowBounds.width));
  const maxY = Math.max(0, Math.round(windowBounds.height));
  const x = Math.min(Math.max(rounded.x, 0), maxX);
  const y = Math.min(Math.max(rounded.y, 0), maxY);
  return {
    x,
    y,
    // The inspector slides beyond the window's right edge. Let the native
    // window clip it rather than resizing the page to the visible slice.
    width: Math.min(rounded.width, maxX),
    height: Math.min(rounded.height, Math.max(0, maxY - y)),
  };
}

export function scaleBoundsForZoom(
  rect: BrowserRect,
  zoomFactor: number,
): BrowserRect {
  if (!Number.isFinite(zoomFactor) || zoomFactor <= 0 || zoomFactor === 1)
    return rect;
  return {
    x: rect.x * zoomFactor,
    y: rect.y * zoomFactor,
    width: rect.width * zoomFactor,
    height: rect.height * zoomFactor,
  };
}

// Tab readiness bounds the initial about:blank load every tab performs: CDP
// commands await it, so a load that never settles would wedge the session's
// entire command queue (#5369 wedge family). The default sits above the 55s
// wait-action ceiling, so only a genuinely stuck load trips it.
const DEFAULT_ENTRY_READY_TIMEOUT_MS = 60_000;
const DEFAULT_AGENT_TAB_PRIME_MS = 300;
// A tab drawing out of sight is a page that never throttles: once the agent
// has sent nothing for this long, its tab stops drawing until the next command.
const DEFAULT_AGENT_IDLE_RELEASE_MS = 15_000;
// A screencast keeps Chromium drawing a view parked outside the window, so CDP
// screenshots of it stay fresh. At this size and rate it delivers next to
// nothing (no frames at all in the spike); it only has to be running.
const AGENT_KEEPALIVE_SCREENCAST = {
  format: "jpeg",
  quality: 1,
  maxWidth: 32,
  maxHeight: 32,
  everyNthFrame: 60,
};

const loadEntryReady = (
  view: { webContents: { loadURL: (url: string) => Promise<void> } },
  timeoutMs: number,
  onLateSuccess?: () => void,
): Promise<void> => {
  const ready = view.webContents.loadURL("about:blank");
  // Keep an unobserved tab initialization failure from becoming an unhandled
  // rejection; callers that need the target still await the raced promise.
  void ready.catch(() => undefined);
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      reject(
        Object.assign(new Error("Browser tab initialization timed out"), {
          code: "BROWSER_DEVTOOLS_UNAVAILABLE",
        }),
      );
    }, timeoutMs);
  });
  // A load that finishes after the timeout already rejected readiness would
  // otherwise leave entry.ready permanently rejected, so every later navigation
  // and command keeps failing until the tab is recreated (#5369 follow-up). Let
  // a late success restore readiness via the caller-supplied repair.
  void ready.then(
    () => {
      if (timedOut) onLateSuccess?.();
    },
    () => undefined,
  );
  return Promise.race([
    ready.finally(() => {
      if (timer !== undefined) clearTimeout(timer);
    }),
    deadline,
  ]);
};

export function createBrowserViewHost(
  options: BrowserViewHostOptions,
): BrowserViewHost {
  const entryReadyTimeoutMs =
    options.entryReadyTimeoutMs ?? DEFAULT_ENTRY_READY_TIMEOUT_MS;
  const agentTabPrimeMs = options.agentTabPrimeMs ?? DEFAULT_AGENT_TAB_PRIME_MS;
  const agentIdleReleaseMs = options.agentIdleReleaseMs ?? DEFAULT_AGENT_IDLE_RELEASE_MS;
  const entries = new Map<string, BrowserSessionEntry>();
  const historyFaviconCache = new WeakMap<
    Session,
    Map<string, Promise<string | undefined>>
  >();
  const signalWatchers = new Map<
    BrowserElectronSession,
    { viewIds: Set<string>; webRequest: BrowserElectronSession["webRequest"] }
  >();
  const shellWebContents =
    options.shellWebContents ?? options.mainWindow.webContents;
  if (!shellWebContents)
    throw new Error("Browser view host requires shell WebContents");
  const viewIdsBySessionId = new Map<string, string>();
  // The window a session's page views live in: its separate window, or the app's.
  const windowOf = (session: BrowserSessionEntry | undefined): BrowserSessionWindow =>
    session?.window ?? options.mainWindow;
  const sessionOfEntry = (entry: BrowserEntry): BrowserSessionEntry | undefined => {
    const viewId = viewIdsBySessionId.get(entry.sessionId);
    return viewId ? entries.get(viewId) : undefined;
  };
  const rendererOwnersByViewId = new Map<string, Set<number>>();
  const tabsByWebContentsId = new Map<number, BrowserEntry>();
  const pendingTemporaryPartitionClears = new Set<Promise<void>>();
  // Workers whose human explicitly picked the temporary profile this run.
  const explicitTemporarySessionIds = new Set<string>();

  // Prefer the worker's choice, then the global default, then Temporary. The
  // store makes the first profile the default; an explicit Temporary choice
  // bypasses it.
  const initialProfileIdForSession = (
    sessionId: string,
  ): BrowserProfileId | null => {
    const store = options.browserProfileStore;
    if (!store || explicitTemporarySessionIds.has(sessionId)) return null;
    const sessionProfileId = store.getSessionProfileId(sessionId);
    if (sessionProfileId === null) return null;
    if (sessionProfileId && store.getProfile(sessionProfileId))
      return sessionProfileId;
    const defaultProfileId = store.getDefaultProfileId();
    if (defaultProfileId && store.getProfile(defaultProfileId))
      return defaultProfileId;
    return null;
  };
  const ipcDisposers: Array<() => void> = [];
  let disposePromise: Promise<void> | null = null;
  // viewId of the panel that most recently held native focus; cleared when the
  // native surface is hidden or destroyed (menu Edit/DevTools targeting).
  let lastFocusedViewId: string | null = null;
  // Separate from native focus: the address bar and tab strip live in the shell
  // renderer, but browser shortcuts must continue to target their panel. Do NOT
  // clear this when the native page is merely hidden (blank tab / measure blip) —
  // that is exactly when ⌘T/⌘W must keep creating/closing browser tabs instead
  // of falling through to new/close terminal.
  let lastUsedViewId: string | null = null;
  const forgetNativeFocus = (viewId: string): void => {
    if (lastFocusedViewId === viewId) lastFocusedViewId = null;
  };
  const forgetBrowserShortcutTarget = (viewId: string): void => {
    if (lastUsedViewId === viewId) lastUsedViewId = null;
  };
  const isBrowserIdle = (session: BrowserSessionEntry): boolean =>
    session.agentBrowserCommands === 0 && session.browserOperations === 0;
  const wakeIfIdle = (session: BrowserSessionEntry): void => {
    if (isBrowserIdle(session))
      session.idleWaiters.splice(0).forEach((wake) => wake());
  };
  // Tabs start unthrottled so agents can drive pages nobody is looking at. A
  // session whose panel is hidden and that nothing is using keeps every page's
  // timers, animations and polling at full speed for as long as it stays open,
  // so let Chromium throttle it then (and, after five hidden minutes, apply
  // its intensive throttling). Agent commands, browser operations, the mobile
  // stream, network capture, DevTools and audible tabs keep pages unthrottled.
  const syncBackgroundThrottling = (session: BrowserSessionEntry): void => {
    const throttle =
      !session.visible &&
      !session.live &&
      !session.devtools &&
      isBrowserIdle(session) &&
      ![...session.tabs.values()].some((entry) => entry.networkCapture?.active);
    for (const entry of session.tabs.values()) {
      const contents = entry.view.webContents;
      if (!contents?.setBackgroundThrottling) continue;
      try {
        const allowed = throttle && contents.isCurrentlyAudible?.() !== true;
        if ((entry.backgroundThrottled ?? false) === allowed) continue;
        contents.setBackgroundThrottling(allowed);
        entry.backgroundThrottled = allowed;
      } catch {
        // The page is being torn down; its throttling no longer matters.
      }
    }
  };
  const waitForBrowserIdle = (
    session: BrowserSessionEntry,
    timeoutMs: number,
  ): Promise<void> =>
    isBrowserIdle(session)
      ? Promise.resolve()
      : new Promise((resolve) => {
          const timer = setTimeout(resolve, timeoutMs);
          session.idleWaiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
  const settlesWithin = (
    promise: Promise<unknown>,
    timeoutMs: number,
  ): Promise<boolean> =>
    new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
      const settle = () => {
        clearTimeout(timer);
        resolve(true);
      };
      void promise.then(settle, settle);
    });
  const setAgentBrowserActivity = (
    session: BrowserSessionEntry,
    action: string,
    active: boolean,
    commandId?: string,
    phase?: BrowserAgentActivityState["phase"],
  ): void => {
    session.agentBrowserCommands = Math.max(
      0,
      session.agentBrowserCommands + (active ? 1 : -1),
    );
    if (session.agentIdleTimer) clearTimeout(session.agentIdleTimer);
    session.agentIdleTimer = undefined;
    if (!active && session.agentBrowserCommands === 0) {
      session.agentIdleTimer = setTimeout(() => releaseIdleAgentTabs(session), agentIdleReleaseMs);
      session.agentIdleTimer.unref?.();
    }
    syncBackgroundThrottling(session);
    if (!active) wakeIfIdle(session);
    shellWebContents.send("browser:agentActivity", {
      viewId: session.viewId,
      active: session.agentBrowserCommands > 0,
      action,
      ...(phase ? { phase } : {}),
      ...(commandId ? { commandId } : {}),
    } satisfies BrowserAgentActivityState);
  };
  const liveViewportOverrides = new WeakMap<BrowserEntry, string>();
  const applyBrowserViewBounds = (
    view: BrowserViewLike,
    bounds: BrowserRect,
    visible?: boolean,
  ): BrowserRect => {
    // Parking a hidden page must only move it: the default offscreen size
    // would reflow it on every inspector close, session switch, and tab switch.
    const current = bounds === OFFSCREEN_BOUNDS ? view.getBounds?.() : undefined;
    const applied = current && current.width > 0 && current.height > 0
      ? { ...bounds, width: current.width, height: current.height }
      : bounds;
    view.setBounds(applied);
    if (visible !== undefined) view.setVisible?.(visible);
    view.setBorderRadius?.(BROWSER_VIEW_BORDER_RADIUS);
    return applied;
  };
  const pushDevToolsState = (
    session: BrowserSessionEntry,
  ): BrowserDevToolsState => {
    const state: BrowserDevToolsState = {
      viewId: session.viewId,
      open: Boolean(session.devtools),
      activeTabId: session.activeTabId,
      placement: session.devtools?.placement ?? session.devtoolsPlacement,
    };
    shellWebContents.send("browser:devtoolsState", state);
    return state;
  };
  const profileStateForSession = (
    session: BrowserSessionEntry,
  ): BrowserProfileViewState => {
    const profile = session.profileId
      ? options.browserProfileStore?.getProfile(session.profileId)
      : undefined;
    return {
      viewId: session.viewId,
      profileId: profile ? session.profileId : null,
      ...(profile ? { profileName: profile.name } : {}),
      temporary: !profile,
    };
  };
  // Read-only: reports the live browser's profile, or the one this session
  // would open with, without creating a browser.
  const agentProfileResult = (sessionId: string) => {
    const viewId = viewIdsBySessionId.get(sessionId);
    const live = viewId ? entries.get(viewId) : undefined;
    const profileId = live ? live.profileId : initialProfileIdForSession(sessionId);
    const profile = profileId
      ? options.browserProfileStore?.getProfile(profileId)
      : undefined;
    return {
      profileId: profile ? profileId : null,
      profileName: profile?.name ?? "Temporary",
      persistent: Boolean(profile),
    };
  };
  const pushProfileState = (
    session: BrowserSessionEntry,
  ): BrowserProfileViewState => {
    const state = profileStateForSession(session);
    shellWebContents.send("browser:profileState", state);
    return state;
  };
  const publicFindState = (entry: BrowserEntry): BrowserFindState => {
    const { requestId: _requestId, ...state } = entry.findState;
    return state;
  };
  const pushFindState = (entry: BrowserEntry): BrowserFindState => {
    const state = publicFindState(entry);
    shellWebContents.send("browser:findState", state);
    return state;
  };
  const resetFindState = (
    entry: BrowserEntry,
    notify = true,
  ): BrowserFindState => {
    entry.findState = {
      viewId: entry.state.viewId,
      tabId: entry.tabId,
      query: "",
      activeMatchOrdinal: 0,
      matches: 0,
      finalUpdate: true,
    };
    return notify ? pushFindState(entry) : publicFindState(entry);
  };

  const destroyDevTools = (session: BrowserSessionEntry): void => {
    const devtools = session.devtools;
    if (!devtools) return;
    session.devtools = undefined;
    syncBackgroundThrottling(session);
    try {
      devtools.contents.closeDevTools?.();
    } catch {
      // Chromium may already have torn down the native DevTools surface.
    }
    pushDevToolsState(session);
  };

  const createTab = (
    session: BrowserSessionEntry,
    activate: boolean,
    syncNativeOnActivate = false,
    preferredTabId?: string,
    popupOptions?: BrowserPopupOptions,
  ): BrowserEntry => {
    if (session.tabs.size > 0) session.livePreviewPending = false;
    const tabId = preferredTabId ?? `t${session.nextTabNumber++}`;
    if (session.tabs.has(tabId)) {
      throw browserError(
        "INVALID_ARGUMENT",
        `Browser tab ${tabId} already exists`,
      );
    }
    const webPreferences: Electron.WebPreferences = {
      backgroundThrottling: false,
      contextIsolation: true,
      nodeIntegration: false,
      partition: session.profilePartition,
      // Chromium's built-in PDF viewer is plugin-backed in Electron. Keep it
      // enabled for AO's browser surface so HTTP(S) PDFs render in-panel.
      plugins: true,
      preload: options.annotatePreloadPath,
      sandbox: true,
    };
    options.prepareBrowserPartition?.(session.profilePartition);
    const view = new options.WebContentsView({
      webPreferences,
      ...(popupOptions?.webContents ? { webContents: popupOptions.webContents } : {}),
    });
    applyBrowserViewBounds(view, OFFSCREEN_BOUNDS, false);
    windowOf(session).contentView.addChildView(view);
    if (session.window) session.window.onNativeViewAdded?.();
    else options.onNativeViewAdded?.();
    view.setBorderRadius?.(BROWSER_VIEW_BORDER_RADIUS);
    // Main-frame sites use this permission for actions such as "Copy link".
    // Keep embedded frames, clipboard reads, and every other permission denied.
    view.webContents.session?.setPermissionCheckHandler?.(
      (contents, permission, _origin, details) =>
        canWriteBrowserClipboard(
          contents,
          permission,
          details.requestingUrl,
          details.isMainFrame,
        ),
    );
    view.webContents.session?.setPermissionRequestHandler?.(
      (contents, permission, callback, details) =>
        callback(
          canWriteBrowserClipboard(
            contents,
            permission,
            details.requestingUrl,
            details.isMainFrame,
          ),
        ),
    );
    // Remote app previews are HTTPS on loopback with AO's own certificate,
    // so Chromium speaks HTTP/2 to them (preview-certificate.ts).
    const viewSession = view.webContents.session;
    if (viewSession?.setCertificateVerifyProc) trustPreviewCertificate(viewSession);
    options.browserDownloadManager?.attach(view.webContents.session);
    let scrollbarStyleKey: string | undefined;
    let scrollbarStyleUpdate = Promise.resolve();
    const applyScrollbarStyle = (): void => {
      scrollbarStyleUpdate = scrollbarStyleUpdate
        .then(async () => {
          const previousKey = scrollbarStyleKey;
          scrollbarStyleKey = await view.webContents.insertCSS(
            BROWSER_NO_DRAG_CSS +
              browserScrollbarCSS(view.webContents.getZoomFactor()),
            { cssOrigin: "user" },
          );
          if (previousKey)
            await view.webContents.removeInsertedCSS(previousKey);
        })
        .catch(() => undefined);
    };
    view.webContents.on("dom-ready", applyScrollbarStyle);
    view.webContents.on("zoom-changed", applyScrollbarStyle);

    const state: BrowserNavState = emptyNavState(session.viewId);
    const entry: BrowserEntry = {
      sessionId: session.sessionId,
      tabId,
      view,
      driver: () => tabDriver(session, entry),
      ready: Promise.resolve(),
      state,
      findState: {
        viewId: session.viewId,
        tabId,
        query: "",
        activeMatchOrdinal: 0,
        matches: 0,
        finalUpdate: true,
      },
      annotationEnabled: false,
      annotationSessions: new Map(),
      documentGeneration: 0,
      navigationGeneration: 0,
      blockedNavigationGeneration: 0,
    };
    session.tabs.set(tabId, entry);
    tabsByWebContentsId.set(view.webContents.id, entry);
    const isCurrentEntry = () =>
      entries.get(session.viewId) === session &&
      session.tabs.get(entry.tabId) === entry;
    // A page can close its own tab: window.close() is allowed when the tab has
    // a single history entry, which is exactly what OAuth popup handlers do
    // after sign-in. Electron then destroys the WebContents and the view's
    // `webContents` becomes undefined, so the tab must leave the session before
    // the next layout or IPC call dereferences it.
    const closedContents = {
      id: view.webContents.id,
      session: view.webContents.session,
      contents: view.webContents,
    };
    view.webContents.on("destroyed", () => {
      if (!isCurrentEntry()) return;
      if (session.profileReplacing) {
        session.tabs.delete(tabId);
        tabsByWebContentsId.delete(closedContents.id);
        return;
      }
      closeTab(session, tabId, undefined, true, closedContents);
    });
    view.webContents.on("found-in-page", (_event, result) => {
      if (
        !isCurrentEntry() ||
        entry.findState.requestId !== result.requestId
      )
        return;
      entry.findState = {
        ...entry.findState,
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
        finalUpdate: result.finalUpdate,
      };
      if (session.activeTabId === entry.tabId) pushFindState(entry);
    });
    // Native Chromium DevTools can be closed from its own window controls. Keep
    // the renderer's toggle state in sync with that user action. Programmatic
    // close/reopen cycles used for retargeting or placement changes are marked
    // and ignored so they do not look like a user close.
    view.webContents.on("devtools-closed", () => {
      const devtools = session.devtools;
      if (!devtools || devtools.contents !== view.webContents) return;
      if (devtools.nativeCloseForReopen) {
        devtools.nativeCloseForReopen = false;
        return;
      }
      session.devtools = undefined;
      syncBackgroundThrottling(session);
      pushDevToolsState(session);
    });
    // Always-on: level 0-2 are verbose/info/warning, 3 is error. This is a
    // native WebContents event, not a CDP domain, so it never competes with
    // agent-browser's own debugger attachment for this tab.
    // Set once the tab's entry exists (below): the agent-tab reports.
    let onRemoteTabReport: ((message: string) => void) | undefined;
    view.webContents.on(
      "console-message",
      (_event, level, message, line, sourceId) => {
        if (message.startsWith(REMOTE_TAB_REPORT)) return onRemoteTabReport?.(message);
        if (level < 3) return;
        const location = sourceId
          ? `${sanitizeBrowserURL(sourceId)}${typeof line === "number" ? `:${line}` : ""}`
          : "";
        recordBrowserSignal(session, {
          kind: "console-error",
          message: location
            ? `${sanitizeURLsInText(message)} (${location})`
            : sanitizeURLsInText(message),
        });
      },
    );
    hardenWebContents(
      view.webContents,
      options,
      entry,
      () => isCurrentEntry() && !session.profileReplacing,
      webPreferences,
      (windowOptions, details) => {
        // Adopt Electron's exact guest, rather than creating an unrelated
        // WebContents. Chromium then preserves the WindowProxy and opener.
        const popup = createTab(
          session, false, false, undefined,
          windowOptions.webContents ? windowOptions : undefined,
        );
        // OpenURLFromTab (e.g. a target=_blank link) may have no native guest.
        // In that case the main process must perform the original navigation.
        if (!windowOptions.webContents && details.url !== "about:blank") {
          const postBody = details.postBody;
          void navigateEntry(popup, details.url, {
            httpReferrer: details.referrer,
            ...(postBody
              ? {
                  postData: postBody.data,
                  extraHeaders: `content-type: ${postBody.contentType}${postBody.boundary ? `; boundary=${postBody.boundary}` : ""}`,
                }
              : {}),
          }).catch(() => undefined);
        }
        // The native guest is still being initialized inside createWindow.
        // Defer queries/layout until Electron has returned from that callback.
        setImmediate(() => {
          if (!isCurrentEntry() || session.tabs.get(popup.tabId) !== popup) return;
          // A popup from the agent's tab becomes the agent's. It comes to the
          // front unless the agent opened it from a tab the person is not
          // looking at.
          const fromAgent = session.agentTargetTabId === entry.tabId;
          if (fromAgent) session.agentTargetTabId = popup.tabId;
          if (!fromAgent || session.activeTabId === entry.tabId)
            activateTab(session, popup.tabId, false);
          queueNativeActiveTabSync(session);
          pushTabsState(options, session, { kind: "popup", tabId: popup.tabId });
        });
        return popup.view.webContents as WebContents;
      },
    );
    wireNavEvents(
      view.webContents,
      options,
      entry,
      () => isCurrentEntry() && session.activeTabId === entry.tabId,
      () => {
        if (!isCurrentEntry()) return;
        if (!isBlankBrowserEntry(entry)) session.livePreviewPending = false;
        if (session.devtools && isBlankBrowserEntry(entry))
          destroyDevTools(session);
        applySessionBounds(session, entry);
      },
      () => {
        if (isCurrentEntry()) pushTabsState(options, session);
      },
      (url, title, incrementVisit) => {
        const profileId = session.profileId;
        if (!isCurrentEntry() || !profileId || !options.browserHistoryStore)
          return;
        // The agent's pages are not the person's history.
        if (entry.agentTab !== undefined) return;
        void options.browserHistoryStore
          .record(profileId, url, title, incrementVisit)
          .catch(() => undefined);
      },
      () => resetFindState(entry, session.activeTabId === entry.tabId),
    );
    wireFaviconEvents(view.webContents, entry, () => {
      if (isCurrentEntry()) pushTabsState(options, session);
    });
    // A tab showing the agent's own browser: its viewer reports the remote
    // page, which the tab then shows and drives as its own. Only AO's own
    // agent-browser viewer is believed (any page can write to its console),
    // and only in a tab opened as an agent tab: a person's tab on the
    // viewer's address (typed, or reopened from Recently Closed) stays theirs.
    onRemoteTabReport = (message: string) => {
      if (!isCurrentEntry() || entry.agentTab === undefined || !options.isAgentBrowserUrl?.(view.webContents.getURL())) return;
      const report = parseRemoteTabReport(message);
      if (!report) return;
      // A follow is news once: each report repeats the viewer's last one.
      const followed = report.follow && report.follow !== entry.remote?.follow ? report.follow : "";
      entry.remote = report;
      entry.agentTab ||= report.tabId;
      entry.driver().show(session.activeTabId === entry.tabId);
      // The page's icon comes inline, as an image data URL (remote-tab.ts),
      // and is shown as is: never fetched from here, where an address the
      // remote page names would be fetched from the person's network. ""
      // is a page without one.
      entry.favicon = report.favicon || undefined;
      // A report lists every agent page: a tab shows its page from the list
      // until its own viewer reports.
      for (const tab of session.tabs.values()) {
        const page = tab.agentTab && report.tabs.find(({ id }) => id === tab.agentTab);
        if (page) tab.listed = page;
      }
      pushTabsState(options, session);
      if (session.activeTabId === entry.tabId) pushNavState(options, entry);
      // Off this tab's own event: the sync may close it.
      setTimeout(() => {
        try {
          if (isCurrentEntry()) syncAgentTabs(session, entry, followed);
        } catch (error) {
          console.warn("Unable to sync the agent browser's tabs", error);
        }
      }, 0);
    };
    wireAutomationEvents(view.webContents, entry);
    // The preview is a separate WebContentsView, so renderer-window keydown
    // listeners never see keys typed here. Forward application shortcuts to the
    // shell renderer so they still work with the panel focused.
    attachAppShortcuts(
      view.webContents,
      Boolean(options.isMac),
      shellWebContents,
      true,
      options.getKeybindingOverrides,
      options.isKeybindingRecording,
      (id, chord) =>
        shouldHandleAppShortcutInBrowserContext(
          id,
          chord,
          Boolean(options.isMac),
        ),
      (id) => {
        if (
          id !== "toggle-browser-devtools" ||
          !isCurrentEntry() ||
          session.profileSwitching
        )
          return;
        lastFocusedViewId = session.viewId;
        void withBrowserOperation(session, () =>
          devtoolsAction(session, "toggle"),
        ).catch(() => undefined);
      },
      undefined,
      undefined,
      undefined,
      (id) => shellWebContents.send(APP_SHORTCUT_PRESSED_CHANNEL, id),
    );
    view.webContents.on("focus", () => {
      if (!isCurrentEntry()) return;
      lastFocusedViewId = session.viewId;
      lastUsedViewId = session.viewId;
      shellWebContents.send("browser:pageFocus", session.viewId);
    });
    attachBrowserShortcuts(view.webContents, () => session, true);
    // A newly-created WebContentsView reports about:blank before its renderer
    // has actually been initialized. CDP commands can hang until that initial
    // document has completed, so make readiness explicit for every tab.
    entry.ready = popupOptions
      ? new Promise<void>((resolve) => {
          const done = () => resolve();
          view.webContents.on("dom-ready", done);
          view.webContents.on("destroyed", done);
          // Bound the wait: an adopted popup that never fires dom-ready or
          // destroyed must not block native tab sync (and the session queue)
          // indefinitely. resolve is idempotent, so an earlier event still wins.
          setTimeout(done, entryReadyTimeoutMs);
        })
      : loadEntryReady(view, entryReadyTimeoutMs, () => {
          entry.ready = Promise.resolve();
        });
    // Keep an unobserved tab initialization failure from becoming an unhandled
    // rejection; callers that need the target still await the original promise.
    void entry.ready.catch(() => undefined);
    if (activate) {
      activateTab(session, tabId, false);
      if (syncNativeOnActivate) queueNativeActiveTabSync(session);
    }
    // A tab can join a session nothing is using (a page's popup while its
    // panel is hidden), and a page that starts playing audio must keep going.
    view.webContents.on("audio-state-changed", () => syncBackgroundThrottling(session));
    syncBackgroundThrottling(session);
    return entry;
  };

  const ensureSession = (
    sessionId: string,
    rendererId?: number,
    createInitialTab = true,
  ): BrowserSessionEntry => {
    const existingViewId = viewIdsBySessionId.get(sessionId);
    const viewId = existingViewId ?? `${rendererId ?? 0}:${sessionId}`;
    let session = entries.get(viewId);
    if (!session) {
      const profileId = initialProfileIdForSession(sessionId);
      const hostId = remoteHostOfBrowserSession(sessionId);
      session = {
        sessionId,
        viewId,
        hostId,
        profileId,
        // Temporary workers still use a persist: partition: Electron's built-in
        // PDF viewer does not reliably render in in-memory partitions, while AO
        // clears this session-scoped partition when the browser session ends.
        profilePartition: sessionBrowserPartition(profileId, hostId),
        tabs: new Map(),
        activeTabId: "",
        nextTabNumber: 1,
        livePreviewPending: true,
        bounds: OFFSCREEN_BOUNDS,
        rendererBounds: OFFSCREEN_BOUNDS,
        zoomFactor: 1,
        visible: false,
        layoutRevision: 0,
        agentBrowserCommands: 0,
        browserOperations: 0,
        idleWaiters: [],
        profileSwitching: false,
        profileReplacing: false,
        profileSwitchTargetId: null,
        nativeOperationQueue: Promise.resolve(),
        devtoolsPlacement: DEFAULT_NATIVE_DEVTOOLS_PLACEMENT,
        signals: { entries: [] },
      };
      entries.set(viewId, session);
      viewIdsBySessionId.set(sessionId, viewId);
      try {
        if (createInitialTab) createTab(session, true);
      } catch (error) {
        for (const entry of session.tabs.values()) {
          tabsByWebContentsId.delete(entry.view.webContents.id);
          disposeNetworkCapture(entry, "session-startup-failed");
          if (!windowOf(session).isDestroyed?.()) destroyTabView(entry);
        }
        session.tabs.clear();
        entries.delete(viewId);
        viewIdsBySessionId.delete(sessionId);
        throw error;
      }
      // A fresh native session starts on the provider's first target. Recording
      // that invariant avoids an unnecessary tab command before the first action;
      // later human selections and popups explicitly invalidate it.
      session.nativeActiveTabId = session.activeTabId;
      pushProfileState(session);
      registerBrowserSignalWatcher(session);
    }
    if (rendererId !== undefined) {
      const owners = rendererOwnersByViewId.get(viewId) ?? new Set<number>();
      owners.add(rendererId);
      rendererOwnersByViewId.set(viewId, owners);
    }
    return session;
  };

  const ensureSessionReady = async (
    sessionId: string,
    rendererId?: number,
    isUnavailable?: () => boolean,
    createInitialTab = true,
  ): Promise<BrowserSessionEntry> => {
    const store = options.browserProfileStore;
    if (store) {
      for (;;) {
        const profileId = initialProfileIdForSession(sessionId);
        if (!profileId || !store.isProfileOperationInProgress(profileId))
          break;
        await store.waitForProfileOperation(profileId);
      }
    }
    if (isUnavailable?.()) {
      throw browserError(
        "BROWSER_TARGET_UNAVAILABLE",
        "Browser renderer is no longer available",
      );
    }
    return ensureSession(sessionId, rendererId, createInitialTab);
  };

  const queueNativeOperation = <T>(
    session: BrowserSessionEntry,
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> => {
    const run = async () => {
      throwIfAborted(signal);
      return operation();
    };
    const queued = session.nativeOperationQueue.then(run, run);
    // A failed operation is returned to its caller, but must not permanently
    // poison the session queue. Keep the tail chained to the actual operation,
    // even when an aborted caller stops awaiting it, so later native work can
    // never overtake an operation already in progress.
    session.nativeOperationQueue = queued.then(
      () => undefined,
      () => undefined,
    );
    return abortableBrowserResult(queued, signal);
  };

  const withBrowserOperation = async <T>(
    session: BrowserSessionEntry,
    operation: () => Promise<T>,
  ): Promise<T> => {
    session.browserOperations += 1;
    syncBackgroundThrottling(session);
    try {
      return await operation();
    } finally {
      session.browserOperations = Math.max(0, session.browserOperations - 1);
      syncBackgroundThrottling(session);
      wakeIfIdle(session);
    }
  };

  // Electron reuses one Session for every worker attached to the same named
  // profile. Register one watcher on that shared object, then route each event
  // back to the owning AO worker by webContentsId. Never broadcast an event to
  // every worker sharing the profile.
  const registerBrowserSignalWatcher = (session: BrowserSessionEntry): void => {
    const firstTab = session.tabs.values().next().value;
    const electronSession = firstTab?.view.webContents.session;
    // Optional in BrowserWebContents (real Electron always provides it; test
    // doubles that don't care about network-failure signals can omit it).
    if (!electronSession?.webRequest) return;
    const existing = signalWatchers.get(electronSession);
    if (existing) {
      existing.viewIds.add(session.viewId);
      return;
    }
    const watcher = {
      viewIds: new Set([session.viewId]),
      webRequest: electronSession.webRequest,
    };
    signalWatchers.set(electronSession, watcher);
    const ownerFor = (
      webContentsId: number | undefined,
    ): BrowserSessionEntry | undefined => {
      if (typeof webContentsId !== "number") return undefined;
      const tab = tabsByWebContentsId.get(webContentsId);
      if (!tab || tab.view.webContents.session !== electronSession)
        return undefined;
      const owner = entries.get(tab.state.viewId);
      if (
        !owner ||
        !watcher.viewIds.has(owner.viewId) ||
        owner.tabs.get(tab.tabId) !== tab
      )
        return undefined;
      return owner;
    };
    const filter = { urls: ["*://*/*"] };
    electronSession.webRequest.onCompleted(filter, (details) => {
      if (details.resourceType === "mainFrame") {
        const owner = ownerFor(details.webContentsId);
        const tab = typeof details.webContentsId === "number" ? tabsByWebContentsId.get(details.webContentsId) : undefined;
        if (owner && tab) observeSiteResponse(owner, tab, details);
        return;
      }
      if (details.resourceType !== "xhr" || details.statusCode < 400) return;
      const owner = ownerFor(details.webContentsId);
      if (!owner) return;
      recordBrowserSignal(owner, {
        kind: "network-failure",
        message: `${details.method} ${sanitizeBrowserURL(details.url)} → ${details.statusCode}`,
      });
    });
    electronSession.webRequest.onErrorOccurred(filter, (details) => {
      if (details.resourceType !== "xhr") return;
      const owner = ownerFor(details.webContentsId);
      if (!owner) return;
      recordBrowserSignal(owner, {
        kind: "network-failure",
        message: `${details.method} ${sanitizeBrowserURL(details.url)} failed: ${details.error}`,
      });
    });
  };

  const unregisterBrowserSignalWatcher = (
    session: BrowserSessionEntry,
    closedSession?: BrowserElectronSession,
  ): void => {
    const firstTab = session.tabs.values().next().value;
    const electronSession = closedSession ?? firstTab?.view.webContents.session;
    if (!electronSession) return;
    const watcher = signalWatchers.get(electronSession);
    if (!watcher) return;
    watcher.viewIds.delete(session.viewId);
    if (watcher.viewIds.size > 0) return;
    watcher.webRequest.onCompleted(null);
    watcher.webRequest.onErrorOccurred(null);
    signalWatchers.delete(electronSession);
  };

  const recordBrowserSignal = (
    session: BrowserSessionEntry,
    entry: Omit<BrowserSignalEntry, "timestamp">,
  ): void => {
    const { entries } = session.signals;
    entries.push({
      ...entry,
      message: externalText(entry.message, MAX_BROWSER_SIGNAL_BYTES),
      timestamp: new Date().toISOString(),
    });
    if (entries.length > MAX_BROWSER_SIGNALS)
      entries.splice(0, entries.length - MAX_BROWSER_SIGNALS);
  };

  const setSiteBlock = (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
    block: BrowserSiteBlock | undefined,
  ): void => {
    const current = entry.siteBlock;
    if (current?.reason === block?.reason && current?.host === block?.host) return;
    entry.siteBlock = block;
    if (block) {
      recordBrowserSignal(session, {
        kind: "site-blocked",
        message: `site-blocked: ${block.host} refuses this browser (${block.reason})`,
      });
    }
    if (session.activeTabId === entry.tabId) pushNavState(options, entry);
  };

  const clearSiteChallenge = (entry: BrowserEntry): void => {
    if (entry.challenge?.timer) clearTimeout(entry.challenge.timer);
    entry.challenge = undefined;
  };

  // Each finished top-level response says whether the site accepts this
  // browser. Hard refusals show at once; a Cloudflare check gets a grace
  // period, since it normally passes by itself and reloads the real page.
  const observeSiteResponse = (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
    details: { url: string; statusCode: number; responseHeaders?: Record<string, string[]> },
  ): void => {
    const response = classifySiteResponse({ url: details.url, statusCode: details.statusCode, headers: details.responseHeaders });
    if (!response) return;
    if (response.kind !== "challenge") {
      clearSiteChallenge(entry);
      setSiteBlock(session, entry, response.kind === "blocked" ? response.block : undefined);
      return;
    }
    const now = Date.now();
    const previous = entry.challenge;
    const count = previous && previous.host === response.host && now - previous.at < SITE_CHALLENGE_LOOP_MS ? previous.count + 1 : 1;
    clearSiteChallenge(entry);
    const challenge: NonNullable<BrowserEntry["challenge"]> = { host: response.host, at: now, count };
    entry.challenge = challenge;
    const block: BrowserSiteBlock = { reason: "verification", host: response.host };
    if (count >= 2) {
      setSiteBlock(session, entry, block);
      return;
    }
    challenge.timer = setTimeout(() => {
      if (entry.challenge !== challenge || entries.get(session.viewId) !== session || session.tabs.get(entry.tabId) !== entry) return;
      setSiteBlock(session, entry, block);
    }, SITE_CHALLENGE_GRACE_MS);
    challenge.timer.unref?.();
  };

  // Starts the keepalive screencast on a parked agent tab. Best effort: it
  // needs agent-browser's debugger attachment, and a page that refuses it
  // only loses fresh screenshots (the capturePage fallback remains).
  const startKeepalive = (entry: BrowserEntry): void => {
    if (entry.stopKeepalive) return;
    const debug = entry.view.webContents.debugger;
    if (!debug?.isAttached()) return;
    const listener = (_event: unknown, method: string, params: Record<string, unknown>) => {
      if (method !== "Page.screencastFrame") return;
      void debug.sendCommand("Page.screencastFrameAck", { sessionId: params.sessionId }).catch(() => undefined);
    };
    debug.on("message", listener);
    const stop = () => {
      if (entry.stopKeepalive !== stop) return;
      entry.stopKeepalive = undefined;
      debug.removeListener("message", listener);
      if (debug.isAttached()) void debug.sendCommand("Page.stopScreencast").catch(() => undefined);
    };
    entry.stopKeepalive = stop;
    void debug.sendCommand("Page.startScreencast", AGENT_KEEPALIVE_SCREENCAST).catch(stop);
  };

  // Stops what keeps the agent's tab working out of sight: the keepalive
  // screencast and focus emulation (a page in the panel, or one the agent
  // left, must report its real focus).
  const releaseAgentTab = (entry: BrowserEntry): void => {
    entry.stopKeepalive?.();
    if (!entry.focusEmulated) return;
    entry.focusEmulated = false;
    const debug = entry.view.webContents.debugger;
    if (debug?.isAttached())
      void debug.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => undefined);
  };

  // The agent's own tab, drawn before: leaving the panel it can keep drawing
  // out of sight at once, with no priming.
  const isAgentsDrawnTab = (session: BrowserSessionEntry, entry: BrowserEntry): boolean =>
    Boolean(options.agentBrowserRuntime) &&
    session.agentTargetTabId === entry.tabId &&
    entry.agentTab === undefined &&
    entry.painted === true;

  // Visible, at its size, outside the window, with the keepalive running.
  const parkAgentTabDrawing = (session: BrowserSessionEntry, entry: BrowserEntry): void => {
    // Show before moving, so Chromium takes the new bounds.
    entry.view.setVisible?.(true);
    applyBrowserViewBounds(entry.view, OFFSCREEN_BOUNDS);
    // The live stream's screencast still runs on it until it moves to the new
    // tab, and stopping that would end a keepalive started now: the agent's
    // next command starts it instead.
    if (session.live?.tabId !== entry.tabId) startKeepalive(entry);
  };

  // The agent went idle: its tabs stop drawing out of sight and are hidden like
  // any other tab the person is not looking at, so their pages throttle again.
  // The tab in the panel, and one the phone live stream owns, keep showing.
  // The agent's next command draws its tab again (keepAgentTabPainted).
  const releaseIdleAgentTabs = (session: BrowserSessionEntry): void => {
    session.agentIdleTimer = undefined;
    if (entries.get(session.viewId) !== session || session.agentBrowserCommands > 0) return;
    for (const entry of session.tabs.values()) {
      const drawing = Boolean(entry.stopKeepalive) || entry.tabId === session.agentTargetTabId;
      releaseAgentTab(entry);
      if (!drawing || entry.agentTab !== undefined || isTabOnScreen(session, entry)) continue;
      if (session.live?.tabId === entry.tabId) continue;
      applyBrowserViewBounds(entry.view, OFFSCREEN_BOUNDS, false);
    }
  };

  // Puts a never-drawn tab on screen where the person cannot see it, so
  // Chromium sets it up for input. Right behind the tab they have in front, at
  // its bounds, while that tab's page shows (a blank tab, or one that failed to
  // load, has its view hidden). Otherwise under the app's own window layer: the
  // shell sits at the bottom of the stack and draws the app over this spot.
  // Only this hidden view moves in the stack, never the person's live page, so
  // their page does not flash. Returns whether it went under the shell.
  const primeOutOfSight = (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
    size: BrowserRect,
  ): boolean => {
    // The session's pages may be in their own window: prime it there.
    const content = windowOf(session).contentView;
    const front = session.tabs.get(session.activeTabId);
    const frontIndex =
      front &&
      front !== entry &&
      isTabOnScreen(session, front) &&
      front.view.getVisible?.() !== false &&
      !isBlankBrowserEntry(front)
        ? content.children?.indexOf(front.view) ?? -1
        : -1;
    if (front && frontIndex >= 0) {
      const ownIndex = content.children?.indexOf(entry.view) ?? -1;
      if (ownIndex > frontIndex) content.addChildView(entry.view, frontIndex);
      // Exactly where the person's tab is, so no edge of it shows.
      entry.view.setBounds(front.view.getBounds?.() ?? session.bounds);
      return false;
    }
    content.addChildView(entry.view, 0);
    entry.view.setBounds({ x: 0, y: 0, width: size.width, height: size.height });
    return true;
  };

  // The agent's tab, when the person is not looking at it, stays drawing where
  // they cannot see it: visible, at the panel's size, moved outside the window.
  // Chromium draws nothing for a view outside its window (CDP screenshots time
  // out), so a keepalive screencast keeps it drawing; and CDP clicks reach a
  // view only once it has been on screen, so a tab that never was is first
  // shown for a moment where it cannot be seen (primeOutOfSight). Measured on
  // Electron 44.7 / macOS (spike 7): screenshots, clicks, navigation and idle
  // all work this way; without either step they do not.
  const keepAgentTabPainted = async (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
  ): Promise<void> => {
    // Only one agent tab draws offscreen: one it left goes back to parked.
    for (const other of session.tabs.values()) {
      if (other === entry || (!other.stopKeepalive && !other.focusEmulated)) continue;
      const drawing = Boolean(other.stopKeepalive);
      releaseAgentTab(other);
      if (drawing && other.tabId !== session.activeTabId)
        applyBrowserViewBounds(other.view, OFFSCREEN_BOUNDS, false);
    }
    if (entry.agentTab !== undefined || isTabOnScreen(session, entry)) return;
    // The live stream already keeps the tab in front drawing offscreen.
    if (session.live && entry.tabId === session.activeTabId) return;
    const size = session.visible && session.bounds.width > 0 && session.bounds.height > 0
      ? session.bounds
      : session.lastVisibleSize ?? OFFSCREEN_BOUNDS;
    const parked = {
      x: OFFSCREEN_BOUNDS.x,
      y: OFFSCREEN_BOUNDS.y,
      width: Math.round(size.width),
      height: Math.round(size.height),
    };
    // Show before moving, so Chromium takes the new bounds.
    entry.view.setVisible?.(true);
    if (!entry.painted) {
      const underShell = primeOutOfSight(session, entry, parked);
      session.primingTabId = entry.tabId;
      try {
        if (agentTabPrimeMs > 0)
          await new Promise((resolve) => setTimeout(resolve, agentTabPrimeMs));
      } finally {
        if (session.primingTabId === entry.tabId) session.primingTabId = undefined;
      }
      entry.painted = true;
      const open = session.tabs.get(entry.tabId) === entry;
      // Back above the shell, where every tab's view lives, also when the
      // person brought it forward meanwhile.
      if (underShell && open) {
        windowOf(session).contentView.addChildView(entry.view);
        if (session.window) session.window.onNativeViewAdded?.();
        else options.onNativeViewAdded?.();
      }
      // The person may have brought it forward, or closed it, meanwhile.
      if (!open || isTabOnScreen(session, entry)) return;
    }
    entry.view.setBounds(parked);
    startKeepalive(entry);
  };

  const ensureNativeActiveTab = async (
    session: BrowserSessionEntry,
    signal?: AbortSignal,
    // Opening, selecting or closing a tab by its ID: no page in front needed.
    tabCommand = false,
  ): Promise<void> => {
    if (!options.agentBrowserRuntime) return;
    // agent-browser follows the agent's tab, not the one the person has in
    // front: the two differ whenever the agent works in the background.
    while (session.nativeActiveTabId !== agentTargetId(session)) {
      const tabId = agentTargetId(session);
      const entry = session.tabs.get(tabId);
      if (!entry)
        throw browserError(
          "BROWSER_TARGET_UNAVAILABLE",
          "Active browser tab is unavailable",
        );
      // agent-browser never sees agent tabs (agentBrowserTargets): with one in
      // front it stays on the person's tab it was on. Only tab commands run
      // then; anything else would act on a page the person is not looking at.
      if (entry.agentTab !== undefined) {
        if (tabCommand) return;
        throw browserError(
          "BROWSER_TARGET_MISMATCH",
          `Browser automation could not target Orchestrator tab ${tabId}`,
        );
      }
      await entry.ready;
      // The human-facing BrowserView state is authoritative. Selecting through
      // agent-browser updates its independent active_page_index before another
      // native command is allowed to run.
      try {
        await options.agentBrowserRuntime.runAction(
          session.sessionId,
          "tab-select",
          { tabId },
          agentBrowserTargets(session),
          signal,
        );
      } catch (error) {
        // The runtime keeps its own tab registry (a real, separate process —
        // not derived live from session.tabs), which can drift after enough
        // tab churn: observed live as "Tab tX not found; run `agent-browser
        // tab` to list open tabs" for a tabId session.tabs still has. Retrying
        // the exact same tab-select would fail identically forever, and every
        // native browser operation for this session (select, close, click,
        // snapshot, ...) routes through this loop — so a bare retry
        // permanently wedges the whole session, not just this one call.
        // A fresh command reconciles AO's targets and gives the native daemon
        // another chance to consume discovery events before one bounded retry.
        if (!isAgentBrowserCommandFailure(error)) throw error;
        try {
          await options.agentBrowserRuntime.runAction(
            session.sessionId,
            "tabs",
            {},
            agentBrowserTargets(session),
            signal,
          );
          await options.agentBrowserRuntime.runAction(
            session.sessionId,
            "tab-select",
            { tabId },
            agentBrowserTargets(session),
            signal,
          );
        } catch (resyncError) {
          if (!isAgentBrowserCommandFailure(resyncError)) throw resyncError;
          // A successful AO command must never mean "agent-browser probably
          // stayed on some other authenticated tab". Do not expose the native
          // process's recovery text across the daemon boundary; callers get one
          // stable AO error and the next command may make a fresh bounded attempt.
          throw browserError(
            "BROWSER_TARGET_MISMATCH",
            `Browser automation could not target Orchestrator tab ${tabId}`,
          );
        }
      }
      session.nativeActiveTabId = tabId;
    }
  };

  function queueNativeActiveTabSync(session: BrowserSessionEntry): void {
    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      POPUP_TARGET_SYNC_TIMEOUT_MS,
    );
    void queueNativeOperation(
      session,
      () => ensureNativeActiveTab(session, controller.signal),
      controller.signal,
    )
      .catch(() => undefined)
      .finally(() => clearTimeout(timeout));
  }

  const openTab = async (
    session: BrowserSessionEntry,
    url: string | undefined,
    activate: boolean,
    reason: "opened" | "popup" = "opened",
    // A popup opened mid-automation (an agent clicked a link that opens a new
    // tab) must sync the automation runtime's own active-target tracking too,
    // the same way the old direct createTab(..., true) call for popups did —
    // otherwise the runtime keeps issuing further actions against the tab the
    // agent was on before the link, not the one it's actually looking at now.
    syncNativeOnActivate = false,
    preview = false,
    // The agent's own `tab new`: the tab is the agent's from creation, before
    // its page can open popups.
    forAgent = false,
  ): Promise<BrowserEntry> => {
    assertTabsNotReplacing(session);
    return withBrowserOperation(session, async () => {
      let normalizedURL: string | undefined;
      if (url) {
        const normalized = normalizeBrowserURL(url);
        if (!isAllowedBrowserURL(normalized.href, options.rendererOrigin)) {
          throw browserError("NAVIGATION_FAILED", "Unsupported browser URL");
        }
        normalizedURL = normalized.href;
      }
      const entry = createTab(session, activate, syncNativeOnActivate);
      // A tab the session's terminal opens (`ao preview`, a link clicked in
      // it) is the agent's from the start, before its page can open popups.
      if (preview) session.previewTabId = entry.tabId;
      if (preview || forAgent) session.agentTargetTabId = entry.tabId;
      registerBrowserSignalWatcher(session);
      await entry.ready;
      if (normalizedURL) {
        const navigation = navigateEntry(entry, normalizedURL);
        pushTabsState(options, session, { kind: reason, tabId: entry.tabId });
        // A failed load still yields a real, usable tab, exactly like
        // navigating an *existing* tab to a dead URL — navigateEntry sets
        // `.error` on the nav state (surfaced separately via
        // browser:navState) and resolves normally rather than throwing.
        // pushTabsState above already told the renderer this tab exists, so
        // rejecting afterward corrupted every caller that inferred "tab
        // exists" from "call succeeded": a dead localhost dev server (the
        // overwhelmingly common case for Recently Closed entries — that's
        // what ao preview produces) left reopenClosedTab's cap-failure
        // rollback treating the failed load as "nothing happened," which
        // resurrected the entry and restored it, forever, on every retry,
        // while the tab it claimed didn't exist sat open with an error page.
        await navigation;
      } else {
        pushTabsState(options, session, { kind: reason, tabId: entry.tabId });
      }
      return entry;
    });
  };

  // Opens a tab bound to one agent browser tab. The binding is set before
  // anything awaits, so the next report already finds the page shown.
  // listed: the page as the reporting viewer lists it.
  const openAgentTab = (
    session: BrowserSessionEntry,
    url: string,
    agentTab: string,
    activate: boolean,
    listed?: { title: string; url: string },
  ): Promise<void> =>
    withBrowserOperation(session, async () => {
      const id = `a${(session.agentTabNumber = (session.agentTabNumber ?? 0) + 1)}`;
      // With no tab in use (the person closed them all), the agent's tab is
      // the one in front: a panel with tabs always has an active one.
      activate ||= !session.tabs.has(session.activeTabId);
      const entry = createTab(session, activate, false, id);
      entry.agentTab = agentTab;
      entry.listed = listed;
      // A viewer holds a socket and a CDP session on the agent's host, and
      // every session showing the agent's browser has its own: a page not
      // brought to the front gets its viewer when first shown (loadViewer).
      // The first agent tab, bound to no page yet, loads its viewer at once:
      // the agent's pages reach the panel through it.
      if (agentTab && !activate) {
        entry.viewer = url;
        pushTabsState(options, session, { kind: "opened", tabId: entry.tabId });
        return;
      }
      await entry.ready;
      const navigation = navigateEntry(entry, url);
      pushTabsState(options, session, { kind: "opened", tabId: entry.tabId });
      await navigation;
    });

  // Loads an agent tab's viewer, pinned to its page, the first time the tab
  // is shown, or once no other viewer is left to report the agent's pages.
  // ponytail: a viewer stays loaded once shown, so a session holds one per
  // agent tab it has shown; unload those left behind (back to `viewer`) if
  // hosts still run short of sockets.
  const loadViewer = (session: BrowserSessionEntry, entry: BrowserEntry): void => {
    const viewer = entry.viewer;
    if (!viewer) return;
    entry.viewer = undefined;
    void withBrowserOperation(session, () => navigateEntry(entry, viewer)).catch(() => undefined);
  };

  // The panel keeps one tab for each of the agent browser's tabs, as with a
  // person's own tabs: a page the agent opens appears as a tab (in front when
  // the agent opened it from the tab in use), and a page that closes takes
  // its tab along, back to the tab that opened it. Main owns this, so each
  // page gets exactly one tab however many viewers report at once.
  const syncAgentTabs = (
    session: BrowserSessionEntry,
    from: BrowserEntry,
    followed: string,
  ): void => {
    const report = from.remote;
    if (!report || session.profileSwitching || session.profileReplacing) return;
    const shown = new Map<string, BrowserEntry>();
    for (const tab of session.tabs.values()) {
      if (tab.agentTab && !shown.has(tab.agentTab)) shown.set(tab.agentTab, tab);
    }
    const closedHere = session.agentTabsClosed;
    for (const [id, { at, closePage }] of closedHere ?? []) {
      // Within 5 s its close is under way, and other viewers may not have heard.
      if (Date.now() - at <= 5_000) continue;
      // A page a person closed that is still listed never got the close (no
      // viewer was connected then): it goes again, through this viewer.
      if (closePage && report.tabs.some((tab) => tab.id === id)) void runInRemoteViewer(from, `close(${JSON.stringify(id)})`);
      else closedHere!.delete(id);
    }
    const inUse = session.activeTabId === from.tabId;
    // A tab the agent opened from the one in use comes to the front, as a
    // link opening a new tab does (one opened below opens in front).
    const follow = followed ? shown.get(followed) : undefined;
    if (inUse && follow) activateTab(session, follow.tabId);
    for (const page of report.tabs) {
      const { id } = page;
      if (shown.has(id) || closedHere?.has(id)) continue;
      shown.set(id, from);
      const url = new URL(from.view.webContents.getURL());
      url.searchParams.set("tab", id);
      void openAgentTab(session, url.href, id, inUse && id === followed, page).catch(() => undefined);
    }
    // A tab without a viewer hears nothing from its page: it goes once no
    // viewer lists the page. Each list is as of its viewer's last report, so
    // a viewer that has not yet heard of a new page takes no tab away.
    const listedPages = new Set([...session.tabs.values()].flatMap((tab) => tab.remote?.tabs.map(({ id }) => id) ?? []));
    for (const tab of [...session.tabs.values()]) {
      if (tab.viewer && tab.agentTab && !listedPages.has(tab.agentTab))
        void closeAgentTab(session, tab.tabId, false).catch((error) => console.warn("Unable to close the agent browser's tab", error));
    }
    // The last agent tab stays (empty) while the agent has no page: its viewer
    // is how the agent's next page reaches the panel.
    const closed = report.closed;
    const others = [...session.tabs.values()].some((tab) => tab !== from && tab.agentTab !== undefined);
    if (!closed || !others || from.closing) return;
    // In front, it hands over to the tab that opened it. Pages opened just
    // above map to `from` itself: no opener to go back to.
    const opener = closed.next ? shown.get(closed.next) : undefined;
    void closeAgentTab(session, from.tabId, false, opener && opener !== from ? opener.tabId : undefined).catch(
      (error) => console.warn("Unable to close the agent browser's tab", error),
    );
  };

  // The one way an agent tab closes, whoever closes it. agent-browser never
  // sees agent tabs (agentBrowserTargets), so this never goes through its
  // tab-select or tab-close. closePage: a tab closed here closes its page in
  // the agent browser, as closing any tab would; a page that closed on its
  // own just takes its tab along. show: the tab to bring forward when this
  // one is in front (else the last tab, as for any tab).
  const closeAgentTab = async (
    session: BrowserSessionEntry,
    tabId: string,
    closePage: boolean,
    show?: string,
  ): Promise<BrowserTabsState> => {
    const entry = session.tabs.get(tabId);
    if (!entry) return listTabs(session);
    const page = entry.agentTab;
    // Its page is going: a report from another viewer that has not heard yet
    // must not bring it back meanwhile.
    if (page) (session.agentTabsClosed ??= new Map()).set(page, { at: Date.now(), closePage });
    if (closePage && page && !entry.remote?.closed) {
      entry.closing = true;
      // Before the view goes: a viewer's socket carries the close. Any viewer
      // closes any page, so one closed before its first report has another
      // agent tab's viewer close it (and one between sockets, syncAgentTabs).
      const via = entry.remote ? entry : [...session.tabs.values()].find((tab) => tab.remote);
      if (via) await Promise.race([runInRemoteViewer(via, `close(${JSON.stringify(page)})`), new Promise((resolve) => setTimeout(resolve, 800))]);
      // Another close (a second click, a profile switch) may have taken the
      // tab meanwhile: nothing left to do.
      if (session.tabs.get(tabId) !== entry) return listTabs(session);
    }
    if (session.nativeActiveTabId === tabId) session.nativeActiveTabId = undefined;
    // The keyboard moves with a close the person made, or off a tab that had
    // it; a page closing on its own leaves it where the person is typing.
    const tabs = closeTab(session, tabId, show, closePage || entry.view.webContents.isFocused?.() === true);
    // The agent's pages reach the panel only through a viewer's reports: one
    // stays loaded while agent tabs are left.
    const left = [...session.tabs.values()].filter((tab) => tab.agentTab !== undefined);
    if (left.length && left.every((tab) => tab.viewer)) loadViewer(session, left[0]!);
    return tabs;
  };

  // How the panel reads and drives a tab: a person's tab is its own page, an
  // agent tab the agent's page, which its viewer reports and drives. Picked
  // here, once: an operation on a tab goes through its driver (entry.driver)
  // rather than checking agentTab. Checks that keep agent tabs out of what is
  // the person's (history, Recently Closed, agent-browser) stay where they are.
  const tabDriver = (session: BrowserSessionEntry, entry: BrowserEntry): TabDriver => {
    const { webContents } = entry.view;
    if (entry.agentTab === undefined)
      return {
        page: () => ({
          url: webContents.getURL(),
          title: webContents.getTitle(),
          canGoBack: webContents.canGoBack(),
          canGoForward: webContents.canGoForward(),
          isLoading: webContents.isLoading(),
        }),
        nav: (command) => {
          if (command === "back") {
            if (webContents.canGoBack()) webContents.goBack();
          } else if (command === "forward") {
            if (webContents.canGoForward()) webContents.goForward();
          } else if (command === "reload") webContents.reload();
          else webContents.stop();
        },
        navigate: (href, loadOptions) => loadEntry(entry, href, loadOptions),
        show: () => undefined,
        // Keep closure serialized with native page actions.
        close: async (signal) =>
          options.agentBrowserRuntime ? closeNativeTab(session, entry.tabId, signal) : closeTab(session, entry.tabId),
      };
    return {
      page: () => {
        const remote = entry.remote;
        if (remote)
          return { url: remote.url, title: remote.title, canGoBack: remote.back, canGoForward: remote.fwd, isLoading: remote.loading };
        // Before its viewer reports, its page is as another viewer lists it,
        // and there is no page history yet: the viewer's own is not the
        // person's to walk (nav).
        const listed = entry.listed;
        return {
          url: listed ? listed.url : webContents.getURL(),
          title: listed ? listed.title : webContents.getTitle(),
          canGoBack: false,
          canGoForward: false,
          isLoading: webContents.isLoading(),
        };
      },
      // Back/Forward/Reload/Stop drive the agent's page through its viewer
      // and never the viewer's own history (Back there left the viewer for
      // about:blank). Before the viewer first reports there is no page to
      // drive: Reload reloads the viewer, and the rest do nothing (Stop would
      // abort the viewer's load). So does Reload in a viewer that has stopped
      // running.
      nav: (command) => {
        if (entry.remote && command === "reload") {
          void viewerRuns(entry)
            .then((runs) => (runs ? runInRemoteViewer(entry, "reload()") : webContents.reload()))
            .catch(() => undefined);
        } else if (entry.remote) void runInRemoteViewer(entry, `${command}()`);
        else if (command === "reload") webContents.reload();
      },
      // An address typed into it loads in the agent's page (nothing happens
      // before its viewer runs); the viewer's own address is main's load of
      // the viewer, into the tab itself.
      navigate: async (href) => {
        if (options.isAgentBrowserUrl?.(href)) return loadEntry(entry, href);
        if (entry.remote) void runInRemoteViewer(entry, `navigate(${JSON.stringify(href)})`);
        return pushNavState(options, entry);
      },
      // Offscreen tabs stay "visible" to their pages, and the agent's Chrome
      // paints only its front page: the viewer streams, and brings its page to
      // the front, only while its tab is the one shown. Shown for the first
      // time, the tab loads its viewer (openAgentTab).
      show: (shown) => {
        if (shown) loadViewer(session, entry);
        if (entry.remote && entry.remote.shown !== shown) void runInRemoteViewer(entry, `show(${shown})`);
      },
      // Never through agent-browser, which never sees agent tabs: the page
      // closes in the agent browser too.
      close: () => closeAgentTab(session, entry.tabId, true),
    };
  };

  function activateTab(
    session: BrowserSessionEntry,
    tabId: string,
    notify = true,
  ): BrowserEntry {
    const next = session.tabs.get(tabId);
    if (!next)
      throw browserError(
        "TAB_NOT_FOUND",
        `Browser tab ${tabId} does not exist`,
      );
    const previous = session.tabs.get(session.activeTabId);
    if (previous && previous !== next) {
      // The agent's tab keeps drawing out of sight, so a command already
      // running on it (a screenshot) still gets a painted page.
      if (isAgentsDrawnTab(session, previous) && session.agentBrowserCommands > 0)
        parkAgentTabDrawing(session, previous);
      else applyBrowserViewBounds(previous.view, OFFSCREEN_BOUNDS, false);
    }
    const priming = session.primingTabId ? session.tabs.get(session.primingTabId) : undefined;
    if (priming && priming !== next && priming !== previous)
      applyBrowserViewBounds(priming.view, OFFSCREEN_BOUNDS);
    session.activeTabId = tabId;
    if (previous && previous !== next) previous.driver().show(false);
    next.driver().show(true);
    if (session.devtools && isBlankBrowserEntry(next)) destroyDevTools(session);
    applySessionBounds(session, next);
    pushNavState(options, next);
    pushFindState(next);
    if (notify) pushTabsState(options, session, { kind: "selected", tabId });
    if (session.devtools) pushDevToolsState(session);
    if (session.devtools && session.devtools.desiredTabId !== tabId) {
      void retargetDevTools(session, tabId).catch(() => undefined);
    }
		if (session.live && session.live.tabId !== tabId) {
			void retargetLiveStream(session).catch((error) =>
				session.live?.sink?.error("BROWSER_CAPTURE_UNAVAILABLE", error instanceof Error ? error.message : "Browser capture failed"),
			);
		}
    return next;
  }

  // Re-verified 2026-08-19: a long-session report claimed tab close buttons
  // eventually "stop working" (tab stays in the rail / count badge doesn't
  // decrement). An accelerated stress repro -- open many tabs and
  // close back to one, 20 cycles, interleaving selectTab/DevTools
  // open-close/annotation-mode toggles -- against this real closeTab/
  // destroyTabView path (see "browser tab lifecycle stress" in
  // browser-view-host.test.ts) completed cleanly with no stuck or leaked
  // tab. Several stabilization fixes already landed on main since the
  // original report and likely already covered it: 73aa2c9bc (stabilize
  // browser tab controls), 7d80f4a32 (prevent wrong tab content after
  // switching), b00aa0414 (cancel stale overlay captures), and 4a98e4a92
  // (release tab menu mirror on selection).
  function closeTab(
    session: BrowserSessionEntry,
    tabId = session.activeTabId,
    // The tab to bring forward when the closed one is in front (default: the
    // last tab), and whether the keyboard moves to it.
    show?: string,
    focus = true,
    closedContents?: {
      id: number;
      session?: BrowserElectronSession;
      contents: BrowserWebContents;
    },
  ): BrowserTabsState {
    assertTabsNotReplacing(session);
    const tab = session.tabs.get(tabId);
    if (!tab)
      throw browserError(
        "TAB_NOT_FOUND",
        `Browser tab ${tabId} does not exist`,
      );
    // An agent tab is the agent's page, not the person's to reopen: Recently
    // Closed only takes the person's own tabs.
    const closedTab = tab.agentTab !== undefined
      ? undefined
      : closedContents
        ? {
            id: tabId,
            url: tab.state.url,
            title: tab.state.title,
            active: false,
            ...(tab.favicon ? { favicon: tab.favicon } : {}),
            untrustedExternalContent: true as const,
          }
        : tabResult(tab, false);
    const wasActive = tabId === session.activeTabId;
    if (closedContents && session.devtools?.contents === closedContents.contents)
      destroyDevTools(session);
    // Activate the replacement BEFORE destroying the closed view. Destroying
    // the focused view first leaves OS focus in limbo until the async close
    // resolves — a second ⌘W in that window bypasses every before-input-event
    // handler and hits the menu's Close item, killing the app window.
    const nextTabId = wasActive
      ? show && show !== tabId && session.tabs.has(show)
        ? show
        : [...session.tabs.keys()].filter((id) => id !== tabId).at(-1)
      : undefined;
    const wasLastTab = session.tabs.size === 1;
    // A destroyed guest's native view must not be laid out as the previous
    // active tab. Remove it before activating the surviving opener.
    if (closedContents) session.tabs.delete(tabId);
    if (nextTabId) activateTab(session, nextTabId, false);
    disposeNetworkCapture(tab, "tab-closed");
    if (session.networkTabId === tabId) session.networkTabId = undefined;
    if (wasLastTab)
      unregisterBrowserSignalWatcher(session, closedContents?.session);
    session.tabs.delete(tabId);
    tabsByWebContentsId.delete(closedContents?.id ?? tab.view.webContents.id);
    if (closedContents) {
      windowOf(session).contentView.removeChildView?.(tab.view);
      if (session.nativeActiveTabId === tabId)
        session.nativeActiveTabId = undefined;
      session.snapshotDeltaBaseline = undefined;
    } else {
      destroyTabView(tab);
    }
    if (session.tabs.size === 0) {
      session.activeTabId = "";
      session.nativeActiveTabId = undefined;
      session.snapshotDeltaBaseline = undefined;
      destroyDevTools(session);
      session.visible = false;
      session.bounds = OFFSCREEN_BOUNDS;
      shellContents(options).focus();
      forgetNativeFocus(session.viewId);
      forgetBrowserShortcutTarget(session.viewId);
      shellContents(options).send("browser:navState", emptyNavState(session.viewId));
    }
    if (wasActive && nextTabId && focus) {
      const replacement = session.tabs.get(nextTabId);
      if (replacement) {
        lastUsedViewId = session.viewId;
        lastFocusedViewId = session.viewId;
        if (isBlankBrowserEntry(replacement)) {
          focusLocation(session);
        } else {
          applySessionBounds(session, replacement);
          replacement.view.webContents.focus();
        }
      }
    }
    const state = listTabs(session, { kind: "closed", tabId, ...(closedTab ? { tab: closedTab } : {}) });
    shellContents(options).send("browser:tabsState", state);
    return state;
  }

  const openUserTab = async (
    session: BrowserSessionEntry,
    url?: string,
    preview = false,
  ): Promise<BrowserTabsState> => {
    if (!options.agentBrowserRuntime) {
      await openTab(session, url, true, "opened", false, preview);
      return listTabs(session);
    }
    return queueNativeOperation(session, async () => {
      // A tab the person opens (a link clicked in chat, the + button) is made
      // here, not through agent-browser's `tab new`. That ran the CLI twice and,
      // the first time, started its daemon, all before the page began to load,
      // so the first link took seconds to appear. The bridge's createTarget
      // ends in this same openTab call anyway. agent-browser hears about the
      // tab from the bridge, and its next command selects the person's tab by
      // CDP identity first (ensureNativeActiveTab), as after a person closes a
      // tab. Creating it directly also keeps a first tab from racing the
      // bootstrap page agent-browser makes when it connects to zero targets.
      // A preview tab is the agent's (openTab): its next command acts there.
      await openTab(session, url, true, "opened", false, preview);
      session.nativeActiveTabId = undefined;
      session.snapshotDeltaBaseline = undefined;
      options.agentBrowserRuntime!.reconcileTargets(session.sessionId);
      return listTabs(session);
    });
  };

  const closeNativeTab = async (
    session: BrowserSessionEntry,
    tabId: string,
    signal?: AbortSignal,
  ): Promise<BrowserTabsState> => {
    return queueNativeOperation(
      session,
      async () => {
        if (!session.tabs.has(tabId)) return listTabs(session);
        if (session.tabs.size === 1) return closeTab(session, tabId);
        try {
          await ensureNativeActiveTab(session, signal, true);
        } catch (error) {
          if (!isBrowserTargetMismatch(error)) throw error;
          throwIfAborted(signal);
          // Target drift must remain fail-closed for page actions, but closing
          // this exact AO-owned view cannot dispatch against another native tab.
          if (session.tabs.has(tabId)) closeTab(session, tabId);
          session.nativeActiveTabId = undefined;
          session.snapshotDeltaBaseline = undefined;
          return listTabs(session);
        }
        try {
          const targets = agentBrowserTargets(session);
          if (signal) {
            await options.agentBrowserRuntime!.runAction(
              session.sessionId,
              "tab-close",
              { tabId },
              targets,
              signal,
            );
          } else {
            await options.agentBrowserRuntime!.runAction(
              session.sessionId,
              "tab-close",
              { tabId },
              targets,
            );
          }
        } catch (error) {
          if (!isAgentBrowserCommandFailure(error)) throw error;
          // Closing the AO-owned WebContentsView by its exact logical ID is safe
          // even when agent-browser forgot that ID. It cannot fall through to a
          // different target, unlike a read or page mutation.
          if (session.tabs.has(tabId)) {
            throwIfAborted(signal);
            closeTab(session, tabId);
          }
        }
        session.nativeActiveTabId = undefined;
        session.snapshotDeltaBaseline = undefined;
        return listTabs(session);
      },
      signal,
    );
  };

  const closeUserTab = async (
    session: BrowserSessionEntry,
    tabId: string,
  ): Promise<BrowserTabsState> => {
    if (!session.tabs.has(tabId)) return listTabs(session);
    const entry = session.tabs.get(tabId)!;
    const wasActive = session.activeTabId === tabId;
    try {
      assertProfileStable(session);
      return await entry.driver().close();
    } catch (error) {
      try {
        options.onTabCloseFailure?.({
          error, sessionId: session.sessionId, tabId,
          tabCount: session.tabs.size, tabPresent: session.tabs.has(tabId),
          wasActive, agentTab: entry.agentTab !== undefined,
        });
      } catch {
        // Logging must not change close semantics.
      }
      // A concurrent close (including the runtime's own Target.closeTarget)
      // may have completed the requested operation before reporting failure.
      // Keep its diagnostic, but don't report an already-closed tab as stuck.
      if (!session.tabs.has(tabId)) return listTabs(session);
      throw error;
    }
  };

  const focusLocation = (session: BrowserSessionEntry): void => {
    lastUsedViewId = session.viewId;
    if (typeof shellWebContents.isFocused === "function") {
      if (!shellWebContents.isFocused()) {
        shellWebContents.focus();
      }
    } else {
      shellWebContents.focus();
    }
    shellWebContents.send("browser:focusLocation", session.viewId);
  };
  const reopenClosedTab = (session: BrowserSessionEntry): void => {
    shellWebContents.send("browser:reopenClosedTab", session.viewId);
  };
  const focusFind = (session: BrowserSessionEntry): void => {
    lastUsedViewId = session.viewId;
    if (typeof shellWebContents.isFocused === "function") {
      if (!shellWebContents.isFocused()) shellWebContents.focus();
    } else {
      shellWebContents.focus();
    }
    const entry = activeEntry(session);
    shellWebContents.send("browser:findOpen", publicFindState(entry));
  };
  function attachBrowserShortcuts(
    contents: Pick<WebContents, "on">,
    getSession: () => BrowserSessionEntry | undefined,
    isNativePage: boolean,
  ): void {
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || options.isKeybindingRecording?.()) return;
      const action = browserShortcutAction(input, Boolean(options.isMac));
      if (!action) {
        // Cmd+Shift+R (Ctrl+Shift+R) in an agent tab reloads its viewer
        // itself, not the agent's page: the way back for a viewer that is
        // stuck (an error page after the agent browser restarted). Anywhere
        // else the key stays the app menu's.
        const session =
          isNativePage && isHardReloadShortcut(input, Boolean(options.isMac))
            ? getSession()
            : undefined;
        const entry = session?.tabs.get(session.activeTabId);
        if (entry?.agentTab === undefined) return;
        event.preventDefault();
        if (!input.isAutoRepeat) entry.view.webContents.reload();
        return;
      }
      const session = getSession();
      if (!session) return;
      // Cmd+F typed in an agent tab is its viewer's: its find searches the
      // agent's page, where AO's would search the viewer's picture of it.
      if (action === "find" && isNativePage && session.tabs.get(session.activeTabId)?.agentTab !== undefined) return;
      event.preventDefault();
      // Consume repeats without re-firing: a held ⌘W must not fall through
      // to the menu's Close item and kill the app window.
      if (input.isAutoRepeat) return;
      lastUsedViewId = session.viewId;
      if (action === "focus-location") {
        focusLocation(session);
        return;
      }
      if (!session.tabs.size && !["new-tab", "reopen-tab"].includes(action)) return;
      if (action === "find") {
        focusFind(session);
        return;
      }
      if (action === "reload") {
        // An agent tab reloads the agent's page, as its toolbar Reload does.
        activeEntry(session).driver().nav("reload");
        return;
      }
      if (action === "back" || action === "forward") {
        invokeNav(session.viewId, action, true);
        return;
      }
      if (action === "new-tab") {
        void openUserTab(session)
          .then(() => {
            // Blank tabs have no page to focus; omnibox is correct. Keep the
            // browser shortcut target so a second ⌘T cannot open a terminal.
            lastUsedViewId = session.viewId;
            focusLocation(session);
          })
          .catch(() => undefined);
        return;
      }
      if (action === "reopen-tab") {
        void queueNativeOperation(session, async () =>
          reopenClosedTab(session),
        ).catch(() => undefined);
        return;
      }
      const closingTabId = session.activeTabId;
      if (session.tabs.size === 1) {
        // Focus the shell first so a fast second ⌘W cannot land in the hidden
        // page and fall through to the menu's Close item.
        const shell = shellContents(options);
        shell.focus();
        void closeUserTab(session, closingTabId)
          .catch(() => undefined);
        return;
      }
      if (isNativePage) {
        // The focused view is about to be destroyed asynchronously. Move OS
        // focus to its replacement synchronously — making it visible first
        // so the focus sticks — or a fast second ⌘W lands in focus limbo
        // and hits the menu's Close item, killing the app window.
        const replacementId = [...session.tabs.keys()]
          .filter((id) => id !== closingTabId)
          .at(-1);
        const replacement = replacementId
          ? session.tabs.get(replacementId)
          : undefined;
        if (replacement) {
          lastUsedViewId = session.viewId;
          lastFocusedViewId = session.viewId;
          applySessionBounds(session, replacement);
          if (isBlankBrowserEntry(replacement)) focusLocation(session);
          else replacement.view.webContents.focus();
        }
      }
      void closeUserTab(session, closingTabId).catch(() => undefined);
    });
  }

  if (typeof shellWebContents.on === "function") {
    attachBrowserShortcuts(
      shellWebContents,
      () => {
        if (lastUsedViewId === null) return undefined;
        return entries.get(lastUsedViewId);
      },
      false,
    );
  }

  function agentBrowserTargets(
    session: BrowserSessionEntry,
  ): AgentBrowserTargetProvider {
    const target = (entry: BrowserEntry): AgentBrowserTarget => ({
      id: entry.tabId,
      url: entry.view.webContents.getURL() || "about:blank",
      title: entry.view.webContents.getTitle(),
      debugger: entry.view.webContents.debugger,
    });
    return {
      // The agent's own browser is not local automation's to drive.
      listTargets: () =>
        [...session.tabs.values()]
          .filter((entry) => entry.agentTab === undefined)
          .map(target),
      createTarget: async (url) => {
        // The agent's own `tab new` opens behind the person's tab (in front
        // only when no tab is) and becomes the agent's; the person's "+"
        // opens in front.
        const forAgent = session.agentOpeningTab === true;
        const entry = await openTab(
          session,
          url === "about:blank" ? undefined : url,
          !forAgent || !session.tabs.has(session.activeTabId),
          "opened",
          false,
          false,
          forAgent,
        );
        return target(entry);
      },
      // agent-browser activates the target it selects, which follows the
      // agent's tab. The tab in front is the person's: only their selection,
      // or AO itself, changes it.
      activateTarget: async (targetId) => {
        const entry = session.tabs.get(targetId);
        if (!entry)
          throw browserError(
            "TAB_NOT_FOUND",
            `Browser tab ${targetId} does not exist`,
          );
        await entry.ready;
      },
      closeTarget: (targetId) => {
        closeTab(session, targetId);
      },
    };
  }

  const retargetDevTools = async (
    session: BrowserSessionEntry,
    tabId = session.activeTabId,
    reveal = false,
  ): Promise<BrowserDevToolsState> => {
    const devtools = session.devtools;
    if (!devtools) return pushDevToolsState(session);
    devtools.desiredTabId = tabId;
    if (reveal) devtools.revealRequested = true;
    const generation = ++devtools.retargetGeneration;
    const retarget = async (): Promise<BrowserDevToolsState> => {
      if (
        session.devtools !== devtools ||
        generation !== devtools.retargetGeneration
      ) {
        return pushDevToolsState(session);
      }
      const entry = session.tabs.get(tabId);
      if (!entry)
        throw browserError(
          "TAB_NOT_FOUND",
          `Browser tab ${tabId} does not exist`,
        );
      await entry.ready;
      if (
        session.devtools !== devtools ||
        generation !== devtools.retargetGeneration
      ) {
        return pushDevToolsState(session);
      }
      const contents = entry.view.webContents;
      if (!contents.openDevTools) {
        throw browserError(
          "BROWSER_DEVTOOLS_UNAVAILABLE",
          "Browser DevTools are unavailable",
        );
      }
      const targetChanged =
        devtools.contents !== contents || devtools.targetTabId !== entry.tabId;
      if (targetChanged) {
        const previousContents = devtools.contents;
        devtools.contents = contents;
        if (devtools.targetTabId || previousContents !== contents) {
          if (previousContents === contents)
            devtools.nativeCloseForReopen = true;
          try {
            previousContents.closeDevTools?.();
          } catch {
            // Chromium may already have closed the previous native surface.
          }
        }
      }
      if (targetChanged || devtools.revealRequested) {
        contents.openDevTools({
          mode: devtools.placement,
          activate: devtools.revealRequested,
        });
      }
      devtools.targetTabId = entry.tabId;
      devtools.revealRequested = false;
      applySessionBounds(session, entry);
      return pushDevToolsState(session);
    };
    const result = devtools.retargetQueue.then(retarget, retarget);
    devtools.retargetQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };

  const openDevTools = async (
    session: BrowserSessionEntry,
  ): Promise<BrowserDevToolsState> => {
    if (!session.tabs.size) return pushDevToolsState(session);
    const entry = activeEntry(session);
    if (isBlankBrowserEntry(entry)) {
      if (session.devtools) destroyDevTools(session);
      return pushDevToolsState(session);
    }
    if (!entry.view.webContents.openDevTools) {
      throw browserError(
        "BROWSER_DEVTOOLS_UNAVAILABLE",
        "Browser DevTools are unavailable",
      );
    }
    if (!session.devtools) {
      session.devtools = {
        contents: entry.view.webContents,
        placement: session.devtoolsPlacement,
        targetTabId: "",
        desiredTabId: entry.tabId,
        retargetGeneration: 0,
        retargetQueue: Promise.resolve(),
        revealRequested: false,
      };
      syncBackgroundThrottling(session);
    }
    return retargetDevTools(session, entry.tabId, true);
  };

  const devtoolsAction = async (
    session: BrowserSessionEntry,
    operation: InternalBrowserDevToolsOperation,
    placement?: BrowserDevToolsPlacement,
  ): Promise<BrowserDevToolsState> => {
    assertProfileStable(session);
    switch (operation) {
      case "open":
        return openDevTools(session);
      case "toggle":
        if (session.devtools) {
          destroyDevTools(session);
          return pushDevToolsState(session);
        }
        return openDevTools(session);
      case "close":
        destroyDevTools(session);
        return pushDevToolsState(session);
      case "setPlacement":
        if (!placement)
          throw browserError(
            "INVALID_ARGUMENT",
            "DevTools placement is required",
          );
        return setDevToolsPlacement(session, placement);
    }
  };

  const setDevToolsPlacement = (
    session: BrowserSessionEntry,
    placement: BrowserDevToolsPlacement,
  ): BrowserDevToolsState => {
    if (
      !Object.hasOwn(
        { right: true, bottom: true, left: true, undocked: true },
        placement,
      )
    ) {
      throw browserError(
        "INVALID_ARGUMENT",
        "Unsupported browser DevTools placement",
      );
    }
    session.devtoolsPlacement = placement;
    const devtools = session.devtools;
    if (!devtools) return pushDevToolsState(session);
    devtools.placement = placement;
    const contents = activeEntry(session).view.webContents;
    if (!contents.openDevTools) {
      throw browserError(
        "BROWSER_DEVTOOLS_UNAVAILABLE",
        "Browser DevTools are unavailable",
      );
    }
    const previousContents = devtools.contents;
    if (previousContents === contents) devtools.nativeCloseForReopen = true;
    devtools.contents = contents;
    try {
      previousContents.closeDevTools?.();
    } catch {
      // Chromium may already have closed the native surface.
      devtools.nativeCloseForReopen = false;
    }
    devtools.targetTabId = session.activeTabId;
    try {
      contents.openDevTools({
        mode: placement,
        activate: placement === "undocked",
      });
    } catch (error) {
      devtools.nativeCloseForReopen = false;
      throw error;
    }
    return pushDevToolsState(session);
  };

  function applySessionBounds(
    session: BrowserSessionEntry,
    entry: BrowserEntry,
  ): void {
    syncLiveViewport(session, entry);
    // A recording is captured from a surface of its own size. In the session's
    // own window that is the window; with no window it is off screen.
    const pinned = session.live?.recording?.viewport;
    if (!session.visible || (pinned && !session.window)) {
      if (session.live) {
        // A never-shown hidden WebContentsView has no compositor surface:
        // screencast emits nothing and captureScreenshot can wait forever.
        // Show the native view before moving it so Chromium updates its bounds,
        // but keep it completely outside the window while mobile is watching.
        entry.view.setVisible?.(true);
        const parkingBounds = applyBrowserViewBounds(
          entry.view,
          pinned ? { ...OFFSCREEN_BOUNDS, width: pinned.width, height: pinned.height } : OFFSCREEN_BOUNDS,
        );
        const parked = entry.view.getBounds?.();
        if (parked && (parked.x !== parkingBounds.x || parked.y !== parkingBounds.y ||
          parked.width !== parkingBounds.width || parked.height !== parkingBounds.height)) {
          entry.view.setVisible?.(false);
          session.live.sink?.error("BROWSER_CAPTURE_UNAVAILABLE", "Browser capture could not be parked outside the desktop window");
        }
      } else if (isAgentsDrawnTab(session, entry) && session.agentBrowserCommands > 0) {
        // The panel closing must not stop the agent's tab drawing mid-command.
        parkAgentTabDrawing(session, entry);
      } else {
        applyBrowserViewBounds(entry.view, OFFSCREEN_BOUNDS, false);
      }
      return;
    }
    // Keep the initialized blank target available to automation, but let the
    // renderer show AO's empty-page UI instead of Chromium's white about:blank.
    // A destroyed WebContents (page called window.close()) leaves the view's
    // `webContents` undefined until the "destroyed" handler drops the tab.
    const currentURL = entry.view.webContents?.getURL();
    if (!currentURL || currentURL === "about:blank") {
      applyBrowserViewBounds(entry.view, session.bounds, false);
      return;
    }
    const drawn = session.bounds.width > 0 && session.bounds.height > 0;
    applyBrowserViewBounds(entry.view, session.bounds, drawn);
    if (drawn) {
      entry.painted = true;
      // In the panel it draws anyway, and reports its real focus; the live
      // stream may run its own screencast on this tab.
      releaseAgentTab(entry);
    }
  }

  const isRendererOwned = (
    event: IpcMainInvokeEvent | IpcMainEvent,
    viewId: string,
  ): boolean =>
    rendererOwnersByViewId.get(viewId)?.has(event.sender.id) ?? false;

  function assertProfileStable(session: BrowserSessionEntry): void {
    if (session.profileSwitching) {
      throw browserError(
        "BROWSER_PROFILE_SWITCHING",
        "Browser profile switching is in progress",
      );
    }
  }

  // openTab/closeTab also run inside work admitted before a switch started
  // (agent tab-new/tab-close, popups), so they refuse only while tabs are
  // actually being replaced. Entry points check assertProfileStable.
  function assertTabsNotReplacing(session: BrowserSessionEntry): void {
    if (session.profileReplacing) {
      throw browserError(
        "BROWSER_PROFILE_SWITCHING",
        "Browser profile switching is in progress",
      );
    }
  }

  const setBounds = (
    { viewId, revision, rect, visible, surface }: BrowserBoundsInput,
    zoomFactor = 1,
  ): BrowserBoundsInput | undefined => {
    const session = entries.get(viewId);
    if (
      !session ||
      // Another panel of the same session (the app window's, while the pages
      // are in their own window, or the reverse) does not place the pages.
      Boolean(session.window) !== (surface === "window") ||
      !Number.isSafeInteger(revision) ||
      revision <= session.layoutRevision
    )
      return;
    session.layoutRevision = revision;
    const effectiveZoomFactor =
      Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
    session.zoomFactor = effectiveZoomFactor;
    if (!visible) {
      session.bounds = OFFSCREEN_BOUNDS;
      session.visible = false;
      if (!session.profileSwitching && session.tabs.size > 0)
        applySessionBounds(session, activeEntry(session));
      syncBackgroundThrottling(session);
      // Hiding the native surface (blank tab, transient measure) must not drop
      // the browser shortcut target — the panel chrome is still the context.
      forgetNativeFocus(viewId);
      return { viewId, revision, rect: session.bounds, visible: false };
    }
    // The renderer measures the slot in page-zoomed CSS pixels, while
    // WebContentsView bounds are window coordinates. Convert before clamping so
    // Cmd+/Cmd- page zoom does not detach the native view from its React slot.
    session.rendererBounds = { ...rect };
    session.bounds = clampBoundsToWindow(
      scaleBoundsForZoom(rect, effectiveZoomFactor),
      windowOf(session).getContentBounds(),
    );
    session.visible = true;
    syncBackgroundThrottling(session);
    if (session.bounds.width > 0 && session.bounds.height > 0) {
      session.lastVisibleSize = {
        width: session.bounds.width,
        height: session.bounds.height,
      };
    }
    // A profile replacement may temporarily have no active tab. Keep accepting
    // renderer geometry during that interval; rebuilt tabs receive the latest
    // bounds instead of a stale pre-switch viewport.
    if (!session.profileSwitching && session.tabs.size > 0)
      applySessionBounds(session, activeEntry(session));
    // The shell toolbar can receive focus immediately after the Browser panel
    // becomes visible. Remember that active panel too, so the DevTools shortcut
    // still targets the browser even when the native page itself is not focused.
    lastFocusedViewId = viewId;
    return { viewId, revision, rect: session.bounds, visible: true };
  };

  const navigate = async ({
    viewId,
    url,
    preview,
  }: BrowserNavigateInput): Promise<BrowserNavState> => {
    const session = entries.get(viewId);
    if (!session)
      throw browserError(
        "BROWSER_TARGET_UNAVAILABLE",
        "Browser target is unavailable",
      );
    assertProfileStable(session);
    return withBrowserOperation(session, async () => {
      // What the session's terminal opens (`ao preview`, a link clicked in
      // it) is the agent's tab: its next command acts there.
      if (!session.tabs.size) {
        const entry = await openTab(session, url, true, "opened", false, preview);
        return pushNavState(options, entry);
      }
      const entry = activeEntry(session);
      checkedBrowserURL(url);
      if (preview) {
        session.previewTabId = entry.tabId;
        session.agentTargetTabId = entry.tabId;
      } else if (session.previewTabId === entry.tabId) session.previewTabId = undefined;
      return navigateEntry(entry, url);
    });
  };

  const checkedBrowserURL = (url: string): string => {
    const normalized = normalizeBrowserURL(url);
    if (!isAllowedBrowserURL(normalized.href, options.rendererOrigin)) {
      throw new Error("Unsupported browser URL");
    }
    return normalized.href;
  };

  const navigateEntry = async (
    entry: BrowserEntry,
    url: string,
    loadOptions?: Electron.LoadURLOptions,
  ): Promise<BrowserNavState> => {
    await entry.ready;
    return entry.driver().navigate(checkedBrowserURL(url), loadOptions);
  };

  // Loads a checked address into the tab's own view (navigateEntry).
  const loadEntry = async (
    entry: BrowserEntry,
    href: string,
    loadOptions?: Electron.LoadURLOptions,
  ): Promise<BrowserNavState> => {
    if (!isSameAnnotationPage(entry.view.webContents.getURL(), href)) {
      cancelAnnotation(options, entry, "navigation");
    }
    const owner = entries.get(entry.state.viewId);
    if (owner) owner.livePreviewPending = false;
    // The panel's address bar and buttons follow the tab in front only. A tab
    // loading behind it (the agent's own) keeps its state to itself.
    const announce = (state: BrowserNavState): BrowserNavState => {
      entry.state = state;
      const shownIn = entries.get(state.viewId);
      if (!shownIn || shownIn.activeTabId === entry.tabId)
        shellWebContents.send("browser:navState", state);
      return state;
    };
    const pendingNavigation = { url: href };
    entry.pendingNavigation = pendingNavigation;
    try {
      if (owner?.hostId) await options.routeBrowserPartition?.(owner.profilePartition, owner.hostId);
      if (loadOptions) await entry.view.webContents.loadURL(href, loadOptions);
      else await entry.view.webContents.loadURL(href);
    } catch (err) {
      if ((err as { errorCode?: number })?.errorCode === -3)
        return announce(readNavState(entry));
      entry.view.setVisible?.(false);
      return announce({
        ...readNavState(entry),
        error: String((err as Error)?.message || "Unable to load page"),
      });
    } finally {
      if (entry.pendingNavigation === pendingNavigation)
        entry.pendingNavigation = undefined;
    }
    const session = entries.get(entry.state.viewId);
    if (session?.activeTabId === entry.tabId)
      applySessionBounds(session, entry);
    return announce(readNavState(entry));
  };

  // clear resets the view to a blank page (`ao preview clear`). about:blank is
  // loaded directly, bypassing the URL allowlist — it carries no content and
  // readNavState normalizes it back to an empty url so the panel shows its
  // empty state.
  const clear = async (viewId: string): Promise<BrowserNavState> => {
    const session = entries.get(viewId);
    if (!session)
      throw browserError(
        "BROWSER_TARGET_UNAVAILABLE",
        "Browser target is unavailable",
      );
    assertProfileStable(session);
    session.livePreviewPending = false;
    return withBrowserOperation(session, async () => {
      if (!session.tabs.size) return emptyNavState(viewId);
      const active = activeEntry(session);
      // A cleared preview never blanks the agent's browser. With an agent tab
      // in front, the preview is in the person's tab behind it (where the
      // renderer's showPreview put it), which is blanked there.
      const entry =
        active.agentTab === undefined
          ? active
          : previewTab(session);
      if (!entry) return pushNavState(options, active);
      session.previewTabId = undefined;
      cancelAnnotation(options, entry, "navigation");
      if (entry === active) {
        if (session.devtools) destroyDevTools(session);
        session.visible = false;
        session.bounds = OFFSCREEN_BOUNDS;
        applySessionBounds(session, entry);
        forgetNativeFocus(viewId);
        forgetBrowserShortcutTarget(viewId);
      }
      entry.ready = loadEntryReady(entry.view, entryReadyTimeoutMs, () => {
        entry.ready = Promise.resolve();
      });
      await entry.ready;
      entry.view.webContents.clearHistory();
      return pushNavState(options, active);
    });
  };

  // Best-effort full-viewport page image shared by submit-time snapshots and
  // annotation screenshot copies. Bounded by ANNOTATION_SNAPSHOT_TIMEOUT_MS so
  // a slow/hung capturePage() can never block its caller — on timeout, error,
  // or an empty frame this resolves undefined.
  const capturePageImage = async (
    entry: BrowserEntry,
  ): Promise<NativeImage | undefined> => {
    try {
      const timedOut = Symbol("annotation-snapshot-timeout");
      const image = await Promise.race([
        entry.view.webContents.capturePage(),
        new Promise<typeof timedOut>((resolve) => {
          setTimeout(() => resolve(timedOut), ANNOTATION_SNAPSHOT_TIMEOUT_MS);
        }),
      ]);
      if (image === timedOut || image.isEmpty()) return undefined;
      return image;
    } catch {
      return undefined;
    }
  };

  // Best-effort full-viewport capture for a browser-annotation submit. On
  // timeout, error, or an empty frame this resolves undefined and the caller
  // proceeds with a text-only message.
  const captureAnnotationSnapshot = async (
    entry: BrowserEntry,
  ): Promise<BrowserAnnotationSnapshot | undefined> => {
    const image = await capturePageImage(entry);
    if (!image) return undefined;
    const { width, height } = image.getSize();
    const longestEdge = Math.max(width, height);
    const resized =
      longestEdge > ANNOTATION_SNAPSHOT_MAX_DIMENSION
        ? image.resize(
            width >= height
              ? { width: ANNOTATION_SNAPSHOT_MAX_DIMENSION }
              : { height: ANNOTATION_SNAPSHOT_MAX_DIMENSION },
          )
        : image;
    return { mimeType: "image/png", data: resized.toPNG().toString("base64") };
  };

  const captureScreenshotFallback = async (
    entry: BrowserEntry,
    signal?: AbortSignal,
  ): Promise<NativeImage> => {
    throwIfAborted(signal);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await new Promise<NativeImage>((resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              browserError(
                "SCREENSHOT_UNAVAILABLE",
                "The browser page could not be captured in time",
              ),
            ),
          SCREENSHOT_FALLBACK_TIMEOUT_MS,
        );
        onAbort = () =>
          reject(
            browserError("BROWSER_COMMAND_CANCELED", "Browser command was canceled"),
          );
        signal?.addEventListener("abort", onAbort, { once: true });
        void entry.view.webContents.capturePage().then(resolve, reject);
      });
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  };

  const clearTemporaryPartition = (partition: string): Promise<void> => {
    const clearBrowserProfileData = options.clearBrowserProfileData;
    if (!isTemporaryBrowserPartition(partition) || !clearBrowserProfileData)
      return Promise.resolve();
    const cleanup = Promise.resolve()
      .then(() => clearBrowserProfileData(partition))
      .catch((error) => {
        console.warn("temporary browser profile cleanup failed:", error);
      });
    pendingTemporaryPartitionClears.add(cleanup);
    void cleanup.finally(() => pendingTemporaryPartitionClears.delete(cleanup));
    return cleanup;
  };

  // Move a session's page views between windows, parked offscreen: the panel
  // reports its geometry in the new window once it is laid out there.
  const moveSessionViews = (
    session: BrowserSessionEntry,
    from: BrowserSessionWindow,
    to: BrowserSessionWindow,
  ): void => {
    for (const entry of session.tabs.values()) {
      applyBrowserViewBounds(entry.view, OFFSCREEN_BOUNDS, false);
      try {
        from.contentView.removeChildView?.(entry.view);
      } catch {
        // A closing window may already have torn down its content view.
      }
      to.contentView.addChildView(entry.view);
    }
    session.bounds = OFFSCREEN_BOUNDS;
    session.visible = false;
    syncBackgroundThrottling(session);
    forgetNativeFocus(session.viewId);
  };

  // Recordings waiting for their session's window, by view.
  const recordingWindowWaiters = new Map<string, (opened: boolean) => void>();
  const recordingWindowRequests = new Map<string, { width: number; height: number }>();

  const canAttachWindow = (viewId: string): boolean => {
    const session = entries.get(viewId);
    return Boolean(session && !session.window);
  };

  const attachWindow = (viewId: string, window: BrowserSessionWindow): boolean => {
    const session = entries.get(viewId);
    if (!session || session.window || window.isDestroyed?.()) return false;
    moveSessionViews(session, options.mainWindow, window);
    session.window = window;
    window.onNativeViewAdded?.();
    recordingWindowWaiters.get(viewId)?.(true);
    return true;
  };

  const releaseWindow = (viewId: string): void => {
    const session = entries.get(viewId);
    const window = session?.window;
    if (!session || !window) return;
    session.window = undefined;
    // On app quit the views close with the session instead.
    if (options.mainWindow.isDestroyed?.()) return;
    moveSessionViews(session, window, options.mainWindow);
    options.onNativeViewAdded?.();
  };

  const destroy = (viewId: string): void => {
    const session = entries.get(viewId);
    if (!session) return;
    if (session.agentIdleTimer) clearTimeout(session.agentIdleTimer);
    session.agentIdleTimer = undefined;
    // A separate window gives its views back before they close, and then goes.
    if (session.window) {
      releaseWindow(viewId);
      options.closeSessionWindow?.(viewId);
    }
    // Every teardown path below, including a window that already closed.
    for (const entry of session.tabs.values()) clearSiteChallenge(entry);
		const live = session.live;
		live?.sink?.error("BROWSER_SESSION_CLOSED", "The desktop browser session was closed");
		session.live = undefined;
		if (live?.screencast) void live.screencast.stop();
		// The recording keeps what it captured: the agent can still read it back.
		if (live?.recording) void finishRecording(session, live.recording, "session-closed").catch(() => undefined);
    const partitionToClear =
      session.profileId === null ? session.profilePartition : undefined;
    session.signals.entries.length = 0;
    unregisterBrowserSignalWatcher(session);
    if (options.mainWindow.isDestroyed?.()) session.devtools = undefined;
    else destroyDevTools(session);
    void options.agentBrowserRuntime?.closeSession(session.sessionId);
    entries.delete(viewId);
    viewIdsBySessionId.delete(session.sessionId);
    rendererOwnersByViewId.delete(viewId);
    forgetNativeFocus(viewId);
    forgetBrowserShortcutTarget(viewId);
    // BaseWindow close leaves child WebContents alive, but destroys contentView.
    if (options.mainWindow.isDestroyed?.()) {
      for (const entry of session.tabs.values()) {
        tabsByWebContentsId.delete(entry.view.webContents.id);
        disposeNetworkCapture(entry, "session-closed");
        try {
          entry.view.webContents.close?.();
        } catch {
          // The tab may already have closed before the window teardown.
        }
      }
      if (partitionToClear) clearTemporaryPartition(partitionToClear);
      return;
    }
    for (const entry of session.tabs.values()) {
      tabsByWebContentsId.delete(entry.view.webContents.id);
      disposeNetworkCapture(entry, "session-closed");
      destroyTabView(entry);
    }
    if (partitionToClear) clearTemporaryPartition(partitionToClear);
  };

  const destroyTabView = (entry: BrowserEntry): void => {
    clearSiteChallenge(entry);
    entry.stopKeepalive?.();
    applyBrowserViewBounds(entry.view, OFFSCREEN_BOUNDS, false);
    windowOf(sessionOfEntry(entry)).contentView.removeChildView?.(entry.view);
    if (entry.view.webContents.debugger?.isAttached()) {
      entry.view.webContents.debugger.detach();
    }
    entry.view.webContents.close?.();
  };

  // agentTab and viewer: an agent tab's binding and, until it is first shown,
  // its viewer (BrowserEntry). They are kept as is: its address says nothing
  // while its host is away.
  type SavedBrowserTab = { tabId: string; url?: string; agentTab?: string; viewer?: string };

  const disposeSessionTabs = (session: BrowserSessionEntry): void => {
    for (const entry of session.tabs.values()) {
      tabsByWebContentsId.delete(entry.view.webContents.id);
      disposeNetworkCapture(entry, "profile-switch");
      if (!windowOf(session).isDestroyed?.()) destroyTabView(entry);
    }
    session.tabs.clear();
    session.activeTabId = "";
    session.networkTabId = undefined;
    session.nativeActiveTabId = undefined;
    session.snapshotDeltaBaseline = undefined;
  };

  const savedTabsForSession = (
    session: BrowserSessionEntry,
  ): SavedBrowserTab[] =>
    [...session.tabs.values()].map((entry) => {
      const { tabId, agentTab, viewer } = entry;
      try {
        const url = entry.view.webContents.getURL();
        return {
          tabId,
          agentTab,
          viewer,
          ...(isAllowedBrowserURL(url, options.rendererOrigin) ? { url } : {}),
        };
      } catch {
        return { tabId, agentTab, viewer };
      }
    });

  const rebuildSessionTabs = async (
    session: BrowserSessionEntry,
    savedTabs: SavedBrowserTab[],
    activeTabId: string,
    nextTabNumber: number,
    assertCurrentSession: () => void,
  ): Promise<void> => {
    assertCurrentSession();
    session.activeTabId = "";
    session.nextTabNumber = 1;
    const tabs = savedTabs;
    if (!tabs.length) {
      session.nextTabNumber = nextTabNumber;
      session.nativeActiveTabId = undefined;
      return;
    }
    let highestTabNumber = 1;
    for (const saved of tabs) {
      assertCurrentSession();
      const match = /^t(\d+)$/.exec(saved.tabId);
      if (match)
        highestTabNumber = Math.max(highestTabNumber, Number(match[1]));
      const entry = createTab(session, false, false, saved.tabId);
      // An agent tab stays one, bound to the same page.
      entry.agentTab = saved.agentTab;
      entry.viewer = saved.viewer;
    }
    session.nextTabNumber = Math.max(nextTabNumber, highestTabNumber + 1);
    // Activate before reloading: pages can take seconds to load in the new
    // profile, and IPC, overlay refreshes, and agent commands that run in the
    // meantime all need an active tab (an empty one crashed the main process).
    const nextActiveTabId = session.tabs.has(activeTabId)
      ? activeTabId
      : tabs[0]!.tabId;
    activateTab(session, nextActiveTabId, false);
    for (const saved of tabs) {
      if (!saved.url) continue;
      const entry = session.tabs.get(saved.tabId);
      if (!entry) continue;
      await entry.ready;
      assertCurrentSession();
      try {
        if (session.hostId) await options.routeBrowserPartition?.(session.profilePartition, session.hostId);
        await entry.view.webContents.loadURL(saved.url);
      } catch (error) {
        entry.state = {
          ...readNavState(entry),
          error:
            error instanceof Error
              ? error.message
              : "Unable to reload page after profile switch",
        };
      }
      assertCurrentSession();
    }
    assertCurrentSession();
    // A newly-created agent-browser runtime starts on the provider's first
    // target (agent tabs are none), regardless of which human tab AO restored
    // as active. Preserve that distinction so the next agent command selects
    // the right target.
    session.nativeActiveTabId = tabs.find((tab) => tab.agentTab === undefined)?.tabId;
  };

  const switchProfile = async (
    viewId: string,
    requestedProfileId: BrowserProfileId | null,
  ): Promise<BrowserProfileViewState> => {
    const session = entries.get(viewId);
    if (!session)
      throw browserError(
        "BROWSER_TARGET_UNAVAILABLE",
        "Browser target is unavailable",
      );
    const store = options.browserProfileStore;
    if (!store)
      throw browserError(
        "BROWSER_PROFILE_UNAVAILABLE",
        "Browser profiles are unavailable",
      );
    if (!isValidBrowserProfileSessionId(session.sessionId)) {
      throw browserError(
        "INVALID_ARGUMENT",
        "Worker session ID is invalid for a durable browser profile binding",
      );
    }
    const normalizedRequestedProfileId =
      requestedProfileId === null
        ? null
        : normalizeBrowserProfileId(requestedProfileId);
    if (requestedProfileId !== null && !normalizedRequestedProfileId) {
      throw browserError("INVALID_ARGUMENT", "Profile ID is invalid");
    }
    if (
      normalizedRequestedProfileId !== null &&
      !store.getProfile(normalizedRequestedProfileId)
    ) {
      throw browserError(
        "BROWSER_PROFILE_NOT_FOUND",
        "Browser profile was not found",
      );
    }
    if (normalizedRequestedProfileId === session.profileId)
      return pushProfileState(session);
    if (session.profileSwitching) {
      throw browserError(
        "BROWSER_PROFILE_ACTIVE",
        "Wait for browser activity to finish before switching profiles",
      );
    }
    if (
      normalizedRequestedProfileId !== null &&
      store.isProfileOperationInProgress(normalizedRequestedProfileId)
    ) {
      throw browserError(
        "BROWSER_PROFILE_ACTIVE",
        "Wait for browser profile data operations to finish before switching",
      );
    }

    session.profileSwitching = true;
    session.profileSwitchTargetId = normalizedRequestedProfileId;
    const previousProfileId = session.profileId;
    const previousPartition = session.profilePartition;
    let previousActiveTabId = session.activeTabId;
    let previousNextTabNumber = session.nextTabNumber;
    let savedTabs: SavedBrowserTab[] = [];
    let bindingChanged = false;
    let didTearDown = false;
    const assertCurrentSession = (): void => {
      if (entries.get(viewId) !== session) {
        throw browserError(
          "BROWSER_TARGET_UNAVAILABLE",
          "Browser target is no longer available",
        );
      }
    };
    try {
      // A confirmed human switch outranks in-flight browser work. Setting
      // profileSwitching above already refuses new agent commands; let the ones
      // in flight finish. Page loads can stay pending for as long as a slow page
      // keeps loading, so remember their targets, stop them so navigate()
      // settles, and reload them in the new profile.
      const pendingURLs = new Map<string, string>();
      for (const entry of session.tabs.values()) {
        if (entry.pendingNavigation)
          pendingURLs.set(entry.tabId, entry.pendingNavigation.url);
      }
      if (session.browserOperations > 0) {
        for (const entry of session.tabs.values())
          entry.view.webContents.stop();
      }
      const deadline = Date.now() + PROFILE_SWITCH_SETTLE_MS;
      const assertSettled = (settled: boolean): void => {
        assertCurrentSession();
        if (!settled || !isBrowserIdle(session)) {
          throw browserError(
            "BROWSER_PROFILE_ACTIVE",
            "Wait for browser activity to finish before switching profiles",
          );
        }
      };
      await waitForBrowserIdle(session, PROFILE_SWITCH_SETTLE_MS);
      assertSettled(true);
      // A renderer tab-selection operation does not increment the agent activity
      // counter. Let already-queued native work finish before tearing down CDP,
      // within the same deadline; the queue itself is left intact.
      assertSettled(
        await settlesWithin(session.nativeOperationQueue, deadline - Date.now()),
      );
      session.profileReplacing = true;
      previousActiveTabId = session.activeTabId;
      previousNextTabNumber = session.nextTabNumber;
      savedTabs = savedTabsForSession(session).map((tab) => {
        const url = pendingURLs.get(tab.tabId);
        return url ? { ...tab, url } : tab;
      });
      destroyDevTools(session);
      for (const entry of session.tabs.values())
        cancelAnnotation(options, entry, "navigation");
      await options.agentBrowserRuntime?.closeSession(session.sessionId);
      assertCurrentSession();
      await store.bindSession(session.sessionId, normalizedRequestedProfileId);
      bindingChanged = true;
      assertCurrentSession();

      unregisterBrowserSignalWatcher(session);
      disposeSessionTabs(session);
      didTearDown = true;
      session.profileId = normalizedRequestedProfileId;
      session.profilePartition = sessionBrowserPartition(normalizedRequestedProfileId, session.hostId);
      await rebuildSessionTabs(
        session,
        savedTabs,
        previousActiveTabId,
        previousNextTabNumber,
        assertCurrentSession,
      );
      registerBrowserSignalWatcher(session);
      pushTabsState(options, session);
      pushProfileState(session);
      pushDevToolsState(session);
      if (session.tabs.size) pushNavState(options, activeEntry(session));
      if (normalizedRequestedProfileId === null)
        explicitTemporarySessionIds.add(session.sessionId);
      else explicitTemporarySessionIds.delete(session.sessionId);
      if (previousProfileId === null)
        await clearTemporaryPartition(previousPartition);
      return profileStateForSession(session);
    } catch (error) {
      if (bindingChanged) {
        try {
          await store.bindSession(session.sessionId, previousProfileId);
        } catch (rollbackError) {
          console.error(
            "browser profile binding rollback failed:",
            rollbackError,
          );
        }
      }
      const sessionIsCurrent = entries.get(viewId) === session;
      if (sessionIsCurrent && didTearDown && session.tabs.size > 0) {
        unregisterBrowserSignalWatcher(session);
        disposeSessionTabs(session);
      }
      session.profileId = previousProfileId;
      session.profilePartition = previousPartition;
      if (sessionIsCurrent && didTearDown) {
        try {
          await rebuildSessionTabs(
            session,
            savedTabs,
            previousActiveTabId,
            previousNextTabNumber,
            assertCurrentSession,
          );
          registerBrowserSignalWatcher(session);
          pushTabsState(options, session);
          pushProfileState(session);
          pushDevToolsState(session);
          if (session.tabs.size) pushNavState(options, activeEntry(session));
        } catch (restoreError) {
          console.error("browser profile view rollback failed:", restoreError);
        }
      }
      throw error;
    } finally {
      session.profileSwitching = false;
      session.profileReplacing = false;
      session.profileSwitchTargetId = null;
    }
  };

  const getProfileState = (viewId: string): BrowserProfileViewState | null => {
    const session = entries.get(viewId);
    return session ? profileStateForSession(session) : null;
  };

  const refreshProfileState = (profileId: BrowserProfileId): void => {
    for (const session of entries.values()) {
      if (session.profileId === profileId) pushProfileState(session);
    }
  };

  const getProfileSwitchInfo = (
    viewId: string,
  ): { hasNavigated: boolean; agentActive: boolean } | null => {
    const session = entries.get(viewId);
    if (!session) return null;
    return {
      hasNavigated: [...session.tabs.values()].some(
        (entry) => !isBlankBrowserEntry(entry),
      ),
      // Renderer page loads do not block: switchProfile stops them itself.
      agentActive: session.agentBrowserCommands > 0 || session.profileSwitching,
    };
  };

  const isProfileLive = (profileId: BrowserProfileId): boolean =>
    [...entries.values()].some(
      (session) =>
        session.profileId === profileId ||
        (session.profileSwitching &&
          session.profileSwitchTargetId === profileId),
    );

  const getProfileUsage = (profileId: BrowserProfileId): BrowserProfileUsage[] =>
    [...entries.values()]
      .filter((session) => session.profileId === profileId ||
        (session.profileSwitching && session.profileSwitchTargetId === profileId))
      .map((session) => ({
        viewId: session.viewId,
        sessionId: session.sessionId,
        blocker: session.profileSwitching ? "switching" :
          session.agentBrowserCommands > 0 ? "agent-active" : null,
      }));

  // Called while the store reserves the profile against new users. Start all
  // switches synchronously so each session blocks new agent commands before
  // yielding; wait for every switch (including failures) before releasing it.
  const detachProfile = async (profileId: BrowserProfileId): Promise<void> => {
    const usage = getProfileUsage(profileId);
    const blocked = usage.filter((session) => session.blocker !== null);
    if (blocked.length) {
      throw browserError("BROWSER_PROFILE_ACTIVE",
        `Wait for browser activity to finish in: ${blocked.map((session) => session.sessionId).join(", ")}. Then try again.`);
    }
    const results = await Promise.allSettled(
      usage.map((session) => switchProfile(session.viewId, null)),
    );
    if (results.some((result) => result.status === "rejected")) {
      throw browserError("BROWSER_PROFILE_SWITCH_FAILED",
        "Some browsers could not switch to temporary profiles. The profile was kept. Browsers already switched remain temporary; please try again.");
    }
  };

  const clearProfileData = async (
    profileId: BrowserProfileId,
  ): Promise<void> => {
    const store = options.browserProfileStore;
    if (!store || !options.clearBrowserProfileData) {
      throw browserError(
        "BROWSER_PROFILE_UNAVAILABLE",
        "Browser profile storage is unavailable",
      );
    }
    const partition = store.partitionForProfile(profileId);
    await Promise.all([
      options.clearBrowserProfileData(partition),
      options.browserHistoryStore?.clear(profileId) ?? Promise.resolve(),
    ]);
  };

  const invokeNav = (
    viewId: string,
    command: TabNavCommand,
    cancelForNavigation = false,
    reapplyBounds = false,
  ): BrowserNavState => {
    const session = entries.get(viewId);
    if (!session || !session.tabs.size) return emptyNavState(viewId);
    assertProfileStable(session);
    const entry = activeEntry(session);
    if (cancelForNavigation) {
      cancelAnnotation(options, entry, "navigation");
    }
    if (cancelForNavigation || reapplyBounds) {
      applySessionBounds(session, entry);
    }
    entry.driver().nav(command);
    return pushNavState(options, entry);
  };

  const setAnnotationMode = (
    event: IpcMainInvokeEvent,
    input: BrowserAnnotationModeInput,
  ): void => {
    if (!isRendererOwned(event, input.viewId)) return;
    const browserSession = entries.get(input.viewId);
    if (!browserSession || !browserSession.tabs.size) return;
    assertProfileStable(browserSession);
    const entry = activeEntry(browserSession);
    // An agent tab shows the agent's page as its viewer's picture: a pick
    // would land on the viewer's canvas and report the viewer's address.
    if (input.enabled && entry.agentTab !== undefined) return;
    if (!input.enabled) {
      // Drop the open composer when leaving annotation mode. Keep saved
      // batch annotations/markers so they reappear on the next entry.
      const stored = annotationSessionFor(entry);
      if (stored?.draft) {
        delete stored.draft;
        pushAnnotationState(options, entry, stored);
      }
    }
    entry.annotationEnabled = input.enabled;
    if (input.theme) entry.annotationTheme = input.theme;
    const annotationSession = annotationSessionFor(entry);
    entry.view.webContents.send("browser:annotation:setMode", {
      enabled: input.enabled,
      ...(annotationSession ? { session: annotationSession } : {}),
      ...(entry.annotationTheme ? { theme: entry.annotationTheme } : {}),
    });
    if (input.enabled) entry.view.webContents.focus();
  };

  const updateAnnotationState = (
    event: IpcMainEvent,
    annotationSession: BrowserAnnotationSession | undefined,
  ): void => {
    const entry = tabsByWebContentsId.get(event.sender.id);
    if (!entry || !isValidAnnotationSession(annotationSession)) return;
    storeAnnotationSession(entry, annotationSession);
    pushAnnotationState(options, entry, annotationSession);
  };

  const forwardAnnotationSubmit = async (
    event: IpcMainInvokeEvent,
    payload: BrowserAnnotationPageSubmitPayload | undefined,
  ): Promise<void> => {
    const entry = tabsByWebContentsId.get(event.sender.id);
    const viewId = entry?.state.viewId;
    if (
      !viewId ||
      !entry ||
      !payload ||
      !isValidAnnotationSession(payload.session)
    )
      return;
    const browserSession = entries.get(viewId);
    if (
      !browserSession ||
      browserSession.profileSwitching ||
      browserSession.tabs.get(entry.tabId) !== entry
    )
      return;
    const { pageKey, token: sessionToken } = storeAnnotationSession(
      entry,
      payload.session,
    );
    await withBrowserOperation(browserSession, async () => {
      entry.annotationEnabled = false;
      // Captured now, before returning: the preload only tears down the
      // highlight overlay after this handler resolves, so the frame we grab
      // here still has the selection ring(s) on it and not the prompt box
      // (the preload hides that synchronously before invoking).
      const snapshot = await captureAnnotationSnapshot(entry);
      if (
        entries.get(viewId) !== browserSession ||
        browserSession.tabs.get(entry.tabId) !== entry ||
        browserSession.profileSwitching
      ) {
        return;
      }
      const forwarded: BrowserAnnotationSubmitPayload = {
        viewId,
        tabId: entry.tabId,
        pageKey,
        sessionToken,
        session: payload.session,
        ...(snapshot ? { snapshot } : {}),
      };
      shellWebContents.send("browser:annotation:submitted", forwarded);
    });
  };

  const forwardAnnotationCancel = (
    event: IpcMainEvent,
    payload: BrowserAnnotationPageCancelPayload | undefined,
  ): void => {
    const entry = tabsByWebContentsId.get(event.sender.id);
    const viewId = entry?.state.viewId;
    if (!viewId || !entry) return;
    entry.annotationEnabled = false;
    const forwarded: BrowserAnnotationCancelPayload = {
      viewId,
      reason: payload?.reason ?? "cancel",
    };
    shellWebContents.send("browser:annotation:canceled", forwarded);
  };

  // The annotation toolbar's screenshot button copies the capture to the
  // user's system clipboard instead of queueing an attachment for the next
  // agent batch. Resolves true only when the image actually reached the
  // clipboard, so the page can surface a failure instead of a false "copied".
  const captureAnnotation = async (
    event: IpcMainInvokeEvent,
  ): Promise<boolean> => {
    const entry = tabsByWebContentsId.get(event.sender.id);
    if (!entry || !options.clipboard) return false;
    const image = await capturePageImage(entry);
    if (!image) return false;
    await options.clipboard.writeImage(image);
    return true;
  };

  const discardAnnotationSession = (entry: BrowserEntry): void => {
    entry.annotationSessions.delete(
      annotationPageKey(entry.view.webContents.getURL()),
    );
    entry.view.webContents.send("browser:annotation:setMode", {
      enabled: entry.annotationEnabled,
      ...(entry.annotationTheme ? { theme: entry.annotationTheme } : {}),
    });
    pushAnnotationState(options, entry);
  };

  const discardAnnotationFromPage = (event: IpcMainEvent): void => {
    const entry = tabsByWebContentsId.get(event.sender.id);
    if (entry) discardAnnotationSession(entry);
  };

  const completeAnnotation = (
    event: IpcMainInvokeEvent,
    input: BrowserAnnotationCompleteInput,
  ): void => {
    if (!isRendererOwned(event, input.viewId)) return;
    const browserSession = entries.get(input.viewId);
    if (!browserSession) return;
    const entry = browserSession.tabs.get(input.tabId);
    if (!entry) return;
    const stored = entry.annotationSessions.get(input.pageKey);
    if (!stored || stored.token !== input.sessionToken) return;
    entry.annotationEnabled = false;
    if (input.success) entry.annotationSessions.delete(input.pageKey);
    const active = activeEntry(browserSession) === entry;
    // The page keeps its own copy of the batch and only drops it when handed
    // a replacement, so a sent batch is replaced even on a background tab.
    if (!active && !input.success) return;
    const pageSession = input.success
      ? createBrowserAnnotationSession(stored.session.page.url, stored.session.page.title)
      : annotationSessionFor(entry);
    entry.view.webContents.send("browser:annotation:setMode", {
      enabled: false,
      ...(pageSession ? { session: pageSession } : {}),
      ...(entry.annotationTheme ? { theme: entry.annotationTheme } : {}),
    });
    if (active) pushAnnotationState(options, entry);
  };

  const discardAnnotationFromShell = (
    event: IpcMainInvokeEvent,
    input: BrowserAnnotationDiscardInput,
  ): void => {
    if (!isRendererOwned(event, input.viewId)) return;
    const browserSession = entries.get(input.viewId);
    if (browserSession?.tabs.size) discardAnnotationSession(activeEntry(browserSession));
  };

  const forwardAnnotationAction = (
    event: IpcMainInvokeEvent,
    input: BrowserAnnotationActionInput,
  ): void => {
    if (!isRendererOwned(event, input.viewId)) return;
    const browserSession = entries.get(input.viewId);
    if (!browserSession || !browserSession.tabs.size) return;
    const entry = activeEntry(browserSession);
    if (!entry.annotationEnabled) return;
    entry.view.webContents.send("browser:annotation:action", input.action);
  };

  const handle = <Args extends unknown[], Result>(
    channel: string,
    fn: (event: IpcMainInvokeEvent, ...args: Args) => Result,
  ): void => {
    options.ipcMain.handle(channel, fn);
    ipcDisposers.push(() => options.ipcMain.removeHandler(channel));
  };
  const on = <Args extends unknown[]>(
    channel: string,
    fn: (event: IpcMainEvent, ...args: Args) => void,
  ): void => {
    options.ipcMain.on(channel, fn);
    ipcDisposers.push(() => options.ipcMain.off(channel, fn));
  };

  handle("browser:ensure", async (event, sessionId: string, createInitialTab: boolean = true) => {
    const session = await ensureSessionReady(
      sessionId,
      event.sender.id,
      () => event.sender.isDestroyed?.() ?? false,
      createInitialTab,
    );
    pushDevToolsState(session);
    pushProfileState(session);
    return session.tabs.size ? pushNavState(options, activeEntry(session)) : emptyNavState(session.viewId);
  });
  on("browser:setBounds", (event, input: BrowserBoundsInput) => {
    if (!input || !isRendererOwned(event, input.viewId)) return;
    const applied = setBounds(input, event.sender.getZoomFactor());
    if (applied) event.sender.send("browser:boundsApplied", applied);
  });
  handle("browser:navigate", (event, input: BrowserNavigateInput) =>
    isRendererOwned(event, input.viewId)
      ? navigate(input)
      : emptyNavState(input.viewId),
  );
  handle(
    "browser:history:suggest",
    (event, input: BrowserHistorySuggestInput) => {
      if (
        !input ||
        typeof input.viewId !== "string" ||
        typeof input.query !== "string" ||
        input.query.length > 512 ||
        !isRendererOwned(event, input.viewId)
      ) {
        return [];
      }
      const profileId = entries.get(input.viewId)?.profileId;
      if (!profileId || !options.browserHistoryStore) return [];
      return options.browserHistoryStore.suggest(profileId, input.query);
    },
  );
  handle(
    "browser:history:favicon",
    (event, input: BrowserHistoryFaviconInput) => {
      if (
        !input ||
        typeof input.viewId !== "string" ||
        typeof input.url !== "string" ||
        input.url.length > 4_096 ||
        !isRendererOwned(event, input.viewId)
      ) {
        return undefined;
      }
      const origin = originOf(input.url);
      const entry = entries.get(input.viewId);
      if (!origin || !entry) return undefined;
      const tabSession = (
        activeEntry(entry).view.webContents as unknown as WebContents
      ).session;
      let cache = historyFaviconCache.get(tabSession);
      if (!cache) {
        cache = new Map();
        historyFaviconCache.set(tabSession, cache);
      }
      const cached = cache.get(origin);
      if (cached) return cached;
      const routed = entry.hostId
        ? Promise.resolve(options.routeBrowserPartition?.(entry.profilePartition, entry.hostId))
        : Promise.resolve();
      const pending = routed.then(
        () => fetchFaviconFromSession(tabSession, `${origin}/favicon.ico`),
        () => undefined,
      ).then((favicon) => {
        if (!favicon) cache?.delete(origin);
        return favicon;
      });
      cache.set(origin, pending);
      return pending;
    },
  );
  handle("browser:clear", (event, viewId: string) =>
    isRendererOwned(event, viewId) ? clear(viewId) : emptyNavState(viewId),
  );
  handle("browser:goBack", (event, viewId: string) =>
    isRendererOwned(event, viewId)
      ? invokeNav(viewId, "back", true)
      : emptyNavState(viewId),
  );
  handle("browser:goForward", (event, viewId: string) =>
    isRendererOwned(event, viewId)
      ? invokeNav(viewId, "forward", true)
      : emptyNavState(viewId),
  );
  handle("browser:reload", (event, viewId: string) =>
    isRendererOwned(event, viewId)
      ? invokeNav(viewId, "reload", false, true)
      : emptyNavState(viewId),
  );
  handle("browser:stop", (event, viewId: string) =>
    isRendererOwned(event, viewId)
      ? invokeNav(viewId, "stop", true)
      : emptyNavState(viewId),
  );
  handle("browser:userBrowser", async () => (await options.describeUserBrowser?.()) ?? null);
  // The page comes from the tab itself, never from the renderer.
  handle("browser:openInUserBrowser", async (event, viewId: string): Promise<UserBrowser> => {
    const session = isRendererOwned(event, viewId) ? entries.get(viewId) : undefined;
    const entry = session?.tabs.size ? activeEntry(session) : undefined;
    const url = entry ? readNavState(entry).url : "";
    if (!options.openInUserBrowser || !canOpenInUserBrowser(url, { onHost: entry?.agentTab !== undefined || session?.hostId !== undefined })) {
      throw browserError("BROWSER_URL_FORBIDDEN", "This page cannot be opened in another browser");
    }
    return options.openInUserBrowser(url);
  });
  handle("browser:find", (event, input: BrowserFindInput) => {
    const session =
      typeof input?.viewId === "string" ? entries.get(input.viewId) : undefined;
    if (
      !session ||
      !isRendererOwned(event, input.viewId) ||
      typeof input.query !== "string" ||
      input.query.length > 10_000 ||
      typeof input.forward !== "boolean" ||
      typeof input.newSession !== "boolean"
    ) {
      throw browserError("INVALID_ARGUMENT", "Invalid find-in-page request");
    }
    const entry = activeEntry(session);
    if (!input.query) {
      entry.view.webContents.stopFindInPage("clearSelection");
      return resetFindState(entry);
    }
    const requestId = entry.view.webContents.findInPage(input.query, {
      forward: input.forward,
      findNext: input.newSession,
      matchCase: false,
    });
    if (input.newSession && input.query.length < 4) {
      // Chromium delays new find sessions shorter than four characters by
      // 400 ms. A follow-up request for the same query flushes that pending
      // search immediately without advancing the match. Keep tracking the
      // initial request id because that is the request Chromium emits.
      entry.view.webContents.findInPage(input.query, {
        forward: input.forward,
        findNext: false,
        matchCase: false,
      });
    }
    entry.findState = {
      viewId: session.viewId,
      tabId: entry.tabId,
      query: input.query,
      activeMatchOrdinal: input.newSession
        ? 0
        : entry.findState.activeMatchOrdinal,
      matches: input.newSession ? 0 : entry.findState.matches,
      finalUpdate: false,
      requestId,
    };
    return pushFindState(entry);
  });
  handle("browser:find:stop", (event, input: BrowserFindStopInput) => {
    const session =
      typeof input?.viewId === "string" ? entries.get(input.viewId) : undefined;
    if (!session || !isRendererOwned(event, input.viewId)) {
      throw browserError(
        "INVALID_ARGUMENT",
        "Invalid find-in-page stop request",
      );
    }
    const entry = activeEntry(session);
    entry.view.webContents.stopFindInPage("clearSelection");
    const state = resetFindState(entry);
    if (input.focusPage) {
      if (isBlankBrowserEntry(entry)) focusLocation(session);
      else entry.view.webContents.focus();
    }
    return state;
  });
  handle("browser:captureScreenshot", async (event, viewId: string) => {
    const session =
      typeof viewId === "string" ? entries.get(viewId) : undefined;
    if (!session || !isRendererOwned(event, viewId)) {
      throw browserError(
        "BROWSER_TARGET_UNAVAILABLE",
        "Browser tab is unavailable",
      );
    }
    if (!options.clipboard) {
      throw browserError(
        "SCREENSHOT_UNAVAILABLE",
        "Screenshot clipboard access is unavailable",
      );
    }
    assertProfileStable(session);
    const entry = activeEntry(session);
    await entry.ready;
    if (isBlankBrowserEntry(entry)) {
      throw browserError(
        "SCREENSHOT_UNAVAILABLE",
        "Open a page before taking a screenshot",
      );
    }
    const image = await entry.view.webContents.capturePage();
    if (image.isEmpty()) {
      throw browserError(
        "SCREENSHOT_UNAVAILABLE",
        "The browser page could not be captured",
      );
    }
    await options.clipboard.writeImage(image);
  });
  handle("browser:downloads:list", (event) => {
    if (event.sender.id !== shellWebContents.id) return { downloads: [] };
    return options.browserDownloadManager?.list() ?? { downloads: [] };
  });
  handle(
    "browser:downloads:action",
    (event, input: BrowserDownloadActionInput) => {
      if (
        event.sender.id !== shellWebContents.id ||
        !options.browserDownloadManager
      ) {
        throw browserError(
          "BROWSER_TARGET_UNAVAILABLE",
          "Browser downloads are unavailable",
        );
      }
      return options.browserDownloadManager.action(input);
    },
  );
  handle("browser:downloads:clear", (event) => {
    if (
      event.sender.id !== shellWebContents.id ||
      !options.browserDownloadManager
    ) {
      throw browserError(
        "BROWSER_TARGET_UNAVAILABLE",
        "Browser downloads are unavailable",
      );
    }
    return options.browserDownloadManager.clear();
  });
  handle("browser:getTabs", (event, viewId: string) => {
    const session = entries.get(viewId);
    return session && isRendererOwned(event, viewId)
      ? listTabs(session)
      : emptyTabsState(viewId);
  });
  handle("browser:find:get", (event, viewId: string) => {
    const session = entries.get(viewId);
    return session && session.tabs.size > 0 && isRendererOwned(event, viewId)
      ? publicFindState(activeEntry(session))
      : {
          viewId,
          tabId: "",
          query: "",
          activeMatchOrdinal: 0,
          matches: 0,
          finalUpdate: true,
        };
  });
  handle("browser:selectTab", (event, input: BrowserTabInput) => {
    const session = entries.get(input.viewId);
    if (!session || !isRendererOwned(event, input.viewId))
      return emptyTabsState(input.viewId);
    assertProfileStable(session);
    // The person's selection only changes the tab in front. The agent keeps
    // its own tab (agentTargetTabId), so this neither waits for an agent
    // command in flight nor moves agent-browser.
    activateTab(session, input.tabId);
    return listTabs(session);
  });
  handle("browser:closeTab", (event, input: BrowserTabInput) => {
    const session = entries.get(input.viewId);
    if (!session || !isRendererOwned(event, input.viewId))
      return emptyTabsState(input.viewId);
    // A renderer can still show a tab removed by another close or by its page.
    return closeUserTab(session, input.tabId);
  });
  handle("browser:muteTab", (event, input: BrowserMuteTabInput) => {
    const session = entries.get(input.viewId);
    if (!session || !isRendererOwned(event, input.viewId))
      return emptyTabsState(input.viewId);
    const entry = session.tabs.get(input.tabId);
    if (!entry) return listTabs(session);
    // An agent tab's page plays on the remote host; its local viewer carries
    // no audio of its own, so muting it would not change what the person
    // hears. The tab strip hides the control there; this guard keeps an
    // out-of-date renderer from flipping a state that reads as sound.
    if (entry.agentTab === undefined) entry.view.webContents.setAudioMuted(input.muted);
    return listTabs(session);
  });
  on("browser:panelUsed", (event, viewId: string) => {
    if (isRendererOwned(event, viewId) && entries.has(viewId))
      lastUsedViewId = viewId;
  });
  on("browser:panelBlur", (event, viewId: string) => {
    if (isRendererOwned(event, viewId)) forgetBrowserShortcutTarget(viewId);
  });
  handle("browser:devtools", (event, input: BrowserDevToolsInput) => {
    if (
      !input ||
      typeof input.viewId !== "string" ||
      !isRendererOwned(event, input.viewId)
    ) {
      return emptyDevToolsState(input?.viewId ?? "");
    }
    const session = entries.get(input.viewId);
    if (!session) return emptyDevToolsState(input.viewId);
    assertProfileStable(session);
    if (!["open", "close", "setPlacement"].includes(input.operation)) {
      throw browserError(
        "INVALID_ARGUMENT",
        "Unsupported browser DevTools operation",
      );
    }
    return withBrowserOperation(session, () =>
      devtoolsAction(session, input.operation, input.placement),
    );
  });
  handle("browser:openTab", async (event, input: BrowserOpenTabInput) => {
    const session = entries.get(input.viewId);
    if (!session || !isRendererOwned(event, input.viewId))
      return emptyTabsState(input.viewId);
    assertProfileStable(session);
    let url = input.url;
    if (url) {
      const normalized = normalizeBrowserURL(url);
      if (!isAllowedBrowserURL(normalized.href, options.rendererOrigin)) {
        throw browserError("NAVIGATION_FAILED", "Unsupported browser URL");
      }
      url = normalized.href;
    }
    // The agent's browser opens once, behind the page in use, then shows as
    // one tab per agent page (syncAgentTabs). It never takes over a tab:
    // agent-browser numbers the tabs it sees, and a tab gone from its sight
    // would shift its numbers off AO's. A reconnected host may serve it on a
    // new origin: its tabs move there. On the same origin a viewer reconnects
    // by itself, unless it failed to load while the host was away (an error
    // page, without the viewer's script): that one loads again.
    if (url && options.isAgentBrowserUrl?.(url)) {
      const agentTabs = [...session.tabs.values()].filter((tab) => tab.agentTab !== undefined);
      if (!agentTabs.length) void openAgentTab(session, url, "", false).catch(() => undefined);
      for (const tab of agentTabs) {
        const moved = new URL(url);
        if (tab.agentTab) moved.searchParams.set("tab", tab.agentTab);
        // One not shown yet loads its viewer there when first shown.
        if (tab.viewer) {
          tab.viewer = moved.href;
          continue;
        }
        const sameOrigin = new URL(tab.view.webContents.getURL() || url).origin === moved.origin;
        void (async () => {
          if (sameOrigin && (await viewerRuns(tab))) return;
          await withBrowserOperation(session, () => navigateEntry(tab, moved.href));
        })().catch(() => undefined);
      }
      return listTabs(session);
    }
    return openUserTab(session, url, input.preview);
  });
  handle(
    "browser:annotation:setMode",
    (event, input: BrowserAnnotationModeInput) =>
      setAnnotationMode(event, input),
  );
  on("browser:destroy", (event, viewId: string) => {
    if (isRendererOwned(event, viewId)) destroy(viewId);
  });
  handle(
    "browser:annotation:submit",
    (event, payload: BrowserAnnotationPageSubmitPayload) =>
      forwardAnnotationSubmit(event, payload),
  );
  handle("browser:annotation:capture", (event) => captureAnnotation(event));
  handle(
    "browser:annotation:complete",
    (event, input: BrowserAnnotationCompleteInput) =>
      completeAnnotation(event, input),
  );
  handle(
    "browser:annotation:discard",
    (event, input: BrowserAnnotationDiscardInput) =>
      discardAnnotationFromShell(event, input),
  );
  handle(
    "browser:annotation:action",
    (event, input: BrowserAnnotationActionInput) =>
      forwardAnnotationAction(event, input),
  );
  on(
    "browser:annotation:cancel",
    (event, payload: BrowserAnnotationPageCancelPayload) =>
      forwardAnnotationCancel(event, payload),
  );
  on(
    "browser:annotation:state",
    (event, annotationSession: BrowserAnnotationSession) =>
      updateAnnotationState(event, annotationSession),
  );
  on("browser:annotation:discard", (event) => discardAnnotationFromPage(event));

	// CSS-pixel size the streamed page is laid out at. Remote pointer and wheel
	// input is mapped against this, so it must match what the capture shows.
	function liveViewport(session: BrowserSessionEntry): { width: number; height: number } {
		// A recording made at a chosen size lays the page out at that size.
		const pinned = session.live?.recording?.viewport;
		if (pinned) return { width: pinned.width, height: pinned.height };
		const source = session.visible ? session.bounds : session.lastVisibleSize ?? OFFSCREEN_BOUNDS;
		return {
			width: Math.max(1, Math.round(source.width)),
			height: Math.max(1, Math.round(source.height)),
		};
	}

	// A parked native view has no layout of its own: it keeps the size the
	// desktop last showed, and a session whose panel was never opened has no
	// size at all, so nothing paints and input lands nowhere. Pin the viewport
	// while a parked page is streamed, and release it once the desktop shows it.
	// A recording at a chosen size pins it whether or not the desktop shows the page.
	function syncLiveViewport(session: BrowserSessionEntry, entry: BrowserEntry): void {
		const pinned = session.live?.recording?.viewport;
		const size = pinned || (session.live && !session.visible) ? liveViewport(session) : undefined;
		const mobile = pinned?.mobile === true;
		// In a window smaller than the viewport (a size bigger than the screen),
		// the page keeps its layout and is shown scaled to fit.
		const scale = pinned && session.window && session.visible
			? Math.min(1, session.bounds.width / pinned.width, session.bounds.height / pinned.height)
			: 1;
		const key = size ? `${size.width}x${size.height}${mobile ? ":mobile" : ""}${scale < 1 ? `@${scale.toFixed(3)}` : ""}` : undefined;
		if (liveViewportOverrides.get(entry) === key) return;
		const debug = entry.view.webContents.debugger;
		if (!debug?.isAttached()) {
			if (!key) liveViewportOverrides.delete(entry);
			return;
		}
		if (key) liveViewportOverrides.set(entry, key);
		else liveViewportOverrides.delete(entry);
		const pending = size
			? debug.sendCommand("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 0, mobile, ...(scale < 1 ? { scale } : {}) })
			: debug.sendCommand("Emulation.clearDeviceMetricsOverride");
		void Promise.resolve(pending).catch((error: unknown) => {
			console.warn("AO: browser viewport override failed", key ?? "clear", error);
			if (liveViewportOverrides.get(entry) !== key) return;
			// A failed override is not in place; a failed clear may leave one in
			// place, so the next layout pass clears again.
			if (key) liveViewportOverrides.delete(entry);
			else liveViewportOverrides.set(entry, "unknown");
		});
	}

	function browserLiveState(session: BrowserSessionEntry): BrowserLiveState {
		const current = activeEntry(session);
		const nav = readNavState(current);
		const bounds = liveViewport(session);
		return {
			url: nav.url,
			title: nav.title,
			loading: nav.isLoading,
			canGoBack: nav.canGoBack,
			canGoForward: nav.canGoForward,
			activeTabId: session.activeTabId,
			tabs: [...session.tabs.values()].map((tab) => {
				const state = readNavState(tab);
				return { id: tab.tabId, title: state.title, url: state.url, active: tab.tabId === session.activeTabId };
			}),
			width: bounds.width,
			height: bounds.height,
		};
	}

	function emitLiveState(session: BrowserSessionEntry): BrowserLiveState {
		const state = browserLiveState(session);
		const key = JSON.stringify(state);
		if (session.live?.sink && session.live.lastStateKey !== key) {
			session.live.lastStateKey = key;
			session.live.sink.state(state);
		}
		return state;
	}

	async function stopLiveCapture(session: BrowserSessionEntry): Promise<void> {
		const live = session.live;
		if (!live) return;
		const screencast = live.screencast;
		live.screencast = undefined;
		live.tabId = undefined;
		if (screencast) await screencast.stop();
		if (!session.visible) applySessionBounds(session, activeEntry(session));
	}

	async function retargetLiveStream(session: BrowserSessionEntry): Promise<void> {
		const live = session.live;
		if (!live) return;
		const previousScreencast = live.screencast;
		live.screencast = undefined;
		if (previousScreencast) await previousScreencast.stop();
		if (session.live !== live) return;
		const entry = activeEntry(session);
		await ensureDebugger(entry);
		if (session.live !== live || activeEntry(session) !== entry) return;
		// A page has one screencast: the live stream owns this tab's from here,
		// so stopping the keepalive later cannot end it.
		entry.stopKeepalive?.();
		applySessionBounds(session, entry);
		const cast = new BrowserScreencast(
			entry.view.webContents.debugger!,
			(frame) => {
				if (session.live !== live || live.screencast !== cast || live.tabId !== entry.tabId) return;
				if (live.recording) {
					// A recording must not hold what an agent screenshot may not
					// show: while the page holds a filled secret, its frames stay out.
					if (options.credentialFiller?.holdsFilledSecret?.(session.sessionId, vaultDocumentKey(entry))) live.recording.leaveOutFrame();
					else live.recording.frame(frame);
				}
				if (!live.sink) return;
				live.sink.frame(frame);
				emitLiveState(session);
			},
			(code, message) => live.sink?.error(code, message),
			() => liveViewport(session),
			// A recording off screen needs screenshots when its page goes still; one
			// in its window gets frames as the window paints. A screenshot there
			// would disturb the page the person is watching.
			() =>
				!session.visible ||
				(Boolean(session.live?.recording?.viewport) && !session.window) ||
				windowOf(session).isMinimized?.() === true ||
				windowOf(session).isVisible?.() === false,
			() => captureMaxSize(session),
			() => !session.live?.recording?.viewport,
		);
		live.screencast = cast;
		live.tabId = entry.tabId;
		await cast.start();
		if (session.live !== live || live.screencast !== cast) {
			await cast.stop();
			return;
		}
		emitLiveState(session);
	}

	// The largest frame the capture sends: the phone's usual 1280x720, grown to
	// hold a recording's chosen viewport so a tall phone page is not shrunk.
	function captureMaxSize(session: BrowserSessionEntry): { width: number; height: number } {
		const pinned = session.live?.recording?.viewport;
		if (!pinned) return { width: 1280, height: 720 };
		return {
			width: Math.min(MAX_BROWSER_VIEWPORT, Math.max(1280, pinned.width)),
			height: Math.min(MAX_BROWSER_VIEWPORT, Math.max(720, pinned.height)),
		};
	}

	// Tells the panel a recording laid its page out elsewhere, so it can say so.
	function pushRecordingState(session: BrowserSessionEntry): void {
		const viewport = session.live?.recording?.viewport;
		shellWebContents?.send("browser:recordingState", {
			viewId: session.viewId,
			recording: Boolean(session.live?.recording),
			...(viewport ? { viewport } : {}),
		});
	}

	// A session's last finished recording, until it is read back.
	const finishedRecordings = new Map<string, Promise<BrowserRecordingResult>>();
	let recordingDirectoryReady: Promise<void> | undefined;

	function recordingNumberArg(value: unknown, fallback: number, max: number, name: string): number {
		if (value === undefined || value === null) return fallback;
		const number = typeof value === "number" ? value : Number(value);
		if (!Number.isInteger(number) || number < 1 || number > max) {
			throw browserError("INVALID_ARGUMENT", `${name} must be a whole number from 1 to ${max}`);
		}
		return number;
	}

	// Whether a recording opened its session's window ("opened": it closes it
	// again), sized one already open ("existing": it gives the size back), or
	// records off screen ("none": no window could open).
	type RecordingWindowMode = "opened" | "existing" | "none";
	const recordingWindowModes = new WeakMap<BrowserRecording, RecordingWindowMode>();

	async function prepareRecordingWindow(
		session: BrowserSessionEntry,
		viewport: { width: number; height: number },
	): Promise<RecordingWindowMode> {
		const viewId = session.viewId;
		if (session.window) {
			options.fitSessionWindow?.(viewId, viewport);
			return "existing";
		}
		if (!options.requestSessionWindow) return "none";
		recordingWindowRequests.set(viewId, { width: viewport.width, height: viewport.height });
		try {
			const opened = await new Promise<boolean>((resolve) => {
				const timer = setTimeout(() => resolve(false), options.recordingWindowTimeoutMs ?? 5_000);
				recordingWindowWaiters.set(viewId, (value) => {
					clearTimeout(timer);
					resolve(value);
				});
				options.requestSessionWindow!(viewId, session.sessionId);
			});
			return opened && session.window ? "opened" : "none";
		} finally {
			recordingWindowWaiters.delete(viewId);
			recordingWindowRequests.delete(viewId);
		}
	}

	async function startRecording(session: BrowserSessionEntry, args: Record<string, unknown>): Promise<unknown> {
		const recordingOptions = options.recording;
		if (!recordingOptions) throw browserError("BROWSER_RECORDING_UNAVAILABLE", "Browser recording is unavailable in this app");
		if (session.live?.recording) {
			throw browserError("BROWSER_RECORDING_ACTIVE", "A recording is already running for this session; stop it first");
		}
		const fps = recordingNumberArg(args.fps, DEFAULT_RECORDING_FPS, MAX_RECORDING_FPS, "fps");
		const maxSeconds = recordingNumberArg(args.maxSeconds, DEFAULT_RECORDING_MAX_SECONDS, MAX_RECORDING_MAX_SECONDS, "maxSeconds");
		// Without a size, a recording is a desktop page.
		const requestedSize = typeof args.size === "string" && args.size.trim() ? args.size : "desktop";
		{
			const viewport = resolveBrowserViewport(requestedSize, args.mobile === true);
			if (!viewport) {
				throw browserError(
					"INVALID_ARGUMENT",
					"size must be WIDTHxHEIGHT (240 to 2560 each), desktop, laptop, full-hd, or a device such as iphone-12-pro or ipad-air",
				);
			}
		}
		const viewport = resolveBrowserViewport(requestedSize, args.mobile === true)!;
		// The recording shows and records the agent's own tab.
		followAgentWhileRecording(session, true);
		// The page records in its window, and draws only as large as that window:
		// a size the screen cannot show would be a shrunk page in the video.
		const largest = options.sessionWindowMaxSize?.();
		if (largest && (viewport.width > largest.width || viewport.height > largest.height)) {
			throw browserError(
				"BROWSER_RECORDING_TOO_LARGE",
				`${viewport.width}x${viewport.height} is bigger than a window on this screen can show (up to ${largest.width}x${largest.height}); record at a smaller --size, such as desktop (1280x800) or a WIDTHxHEIGHT within that`,
			);
		}
		if (!session.tabs.size) await openTab(session, undefined, true);
		recordingDirectoryReady ??= recordingOptions.store.prepare().catch((error: unknown) => {
			// A failed setup (a permission, a full disk) is tried again next time.
			recordingDirectoryReady = undefined;
			throw error;
		});
		await recordingDirectoryReady;
		const id = recordingOptions.store.newId();
		const file = recordingOptions.store.fileFor(id);
		let recording: BrowserRecording | undefined;
		const encoder = await recordingOptions.createEncoder(file, (bytes) => {
			if (bytes > MAX_RECORDING_BYTES && recording) void finishRecording(session, recording, "max-size").catch(() => undefined);
		});
		// The page is recorded where the person can watch it: its own window.
		// The recording (and its time limit) starts once that window is ready.
		const windowMode = await prepareRecordingWindow(session, viewport);
		// It must show there: no window, no recording. Only a host that cannot
		// open windows at all (no requestSessionWindow) records off screen.
		if (windowMode === "none" && options.requestSessionWindow) {
			await encoder.abort().catch(() => undefined);
			throw browserError(
				"BROWSER_RECORDING_NO_WINDOW",
				"The recording's window did not open, so nothing was recorded; try record start again",
			);
		}
		// A finished recording nobody read gives way to the new one.
		const previous = finishedRecordings.get(session.sessionId);
		finishedRecordings.delete(session.sessionId);
		void previous?.then((result) => recordingOptions.store.remove(result.id)).catch(() => undefined);
		const started = new BrowserRecording(encoder, {
			id,
			file,
			fps,
			viewport,
			maxDurationMs: maxSeconds * 1000,
			onLimit: (reason) => void finishRecording(session, started, reason).catch(() => undefined),
		});
		recording = started;
		recordingWindowModes.set(started, windowMode);
		if (session.live) {
			session.live.recording = started;
		} else {
			session.live = { recording: started };
			syncBackgroundThrottling(session);
		}
		try {
			// The recording's size changes the page's layout and the frame size: restart.
			await retargetLiveStream(session);
		} catch (error) {
			// Undo what the recording changed (the capture, the page's size, its
			// window) and drop the file it began.
			const failed = finishRecording(session, started, "failed");
			if (finishedRecordings.get(session.sessionId) === failed) finishedRecordings.delete(session.sessionId);
			await failed.then((result) => recordingOptions.store.remove(result.id)).catch(() => undefined);
			throw error;
		}
		pushRecordingState(session);
		return { ...started.status(), window: windowMode, target: agentActionTarget(activeEntry(session)) };
	}

	// A recording shows (in its window) and records the tab in front. While one
	// runs, that is the agent's own tab: the front follows the agent, as the
	// panel shows only that the page is recording elsewhere meanwhile.
	function followAgentWhileRecording(session: BrowserSessionEntry, starting = false): void {
		if ((!starting && !session.live?.recording) || !session.tabs.size) return;
		const target = agentTargetId(session);
		if (target && target !== session.activeTabId && session.tabs.has(target)) activateTab(session, target);
	}

	function finishRecording(
		session: BrowserSessionEntry,
		recording: BrowserRecording,
		reason: BrowserRecordingStopReason,
	): Promise<BrowserRecordingResult> {
		const live = session.live;
		if (live?.recording === recording) {
			live.recording = undefined;
			// No phone is watching: the capture stops with the recording.
			if (!live.sink) void stopCapture(session);
			else if (recording.viewport) {
				// The phone goes on watching the page at the desktop's own size.
				void retargetLiveStream(session).catch((error) =>
					live.sink?.error("BROWSER_CAPTURE_UNAVAILABLE", error instanceof Error ? error.message : "Browser capture failed"),
				);
			}
			// Every tab the recording laid out at its size goes back to its own,
			// and the page back to where the desktop shows it.
			if (recording.viewport) {
				for (const entry of session.tabs.values()) syncLiveViewport(session, entry);
				if (session.tabs.size) applySessionBounds(session, activeEntry(session));
			}
			// A window the recording opened closes (the page docks again); one the
			// person had open gets its own size back.
			const windowMode = recordingWindowModes.get(recording);
			if (windowMode === "opened" && session.window) options.closeSessionWindow?.(session.viewId);
			else if (windowMode === "existing" && session.window) options.fitSessionWindow?.(session.viewId, null);
			pushRecordingState(session);
		}
		const existing = finishedRecordings.get(session.sessionId);
		if (existing && recording.status().recording === false) return existing;
		const result = recording.stop(reason).then((finished) => {
			options.recording?.store.keep(finished);
			return finished;
		});
		finishedRecordings.set(session.sessionId, result);
		result.catch(() => {
			if (finishedRecordings.get(session.sessionId) === result) finishedRecordings.delete(session.sessionId);
		});
		return result;
	}

	async function recordingAction(
		session: BrowserSessionEntry,
		action: string,
		args: Record<string, unknown>,
	): Promise<unknown> {
		switch (action) {
			case "record-start":
				return startRecording(session, args);
			case "record-status": {
				const active = session.live?.recording;
				if (active) return active.status();
				const finished = await finishedRecordings.get(session.sessionId)?.catch(() => undefined);
				return finished ? { recording: false, finished } : { recording: false };
			}
			case "record-stop": {
				const active = session.live?.recording;
				const finished = active
					? finishRecording(session, active, "stopped")
					: finishedRecordings.get(session.sessionId);
				if (!finished) throw browserError("BROWSER_RECORDING_NOT_ACTIVE", "No recording is running for this session");
				return await finished;
			}
			case "record-read": {
				const store = options.recording?.store;
				if (!store) throw browserError("BROWSER_RECORDING_UNAVAILABLE", "Browser recording is unavailable in this app");
				const id = typeof args.id === "string" ? args.id : "";
				const finished = await finishedRecordings.get(session.sessionId)?.catch(() => undefined);
				// Only this session's own recording.
				if (!id || finished?.id !== id) {
					throw browserError("BROWSER_RECORDING_NOT_FOUND", "No finished recording with that id for this session");
				}
				const offset = typeof args.offset === "number" ? args.offset : Number(args.offset ?? 0);
				const chunk = await store.read(id, offset);
				if (chunk.done) finishedRecordings.delete(session.sessionId);
				return chunk;
			}
			default:
				throw browserError("INVALID_ARGUMENT", `Unknown browser recording action ${action}`);
		}
	}

	async function startLiveStream(sessionId: string, streamId: number, sink: BrowserLiveSink): Promise<BrowserLiveState> {
		if (!Number.isSafeInteger(streamId) || streamId <= 0) throw browserError("INVALID_ARGUMENT", "streamId is invalid");
		const session = await ensureSessionReady(sessionId);
		if (session.live?.recording) {
			// A recording already captures the page: the phone joins that capture.
			session.live.streamId = streamId;
			session.live.sink = sink;
			session.live.lastStateKey = undefined;
			return emitLiveState(session);
		}
		if (session.live) await stopLiveCapture(session);
		session.live = { streamId, sink };
		syncBackgroundThrottling(session);
		// Report an empty browser immediately, even before a hidden renderer
		// finishes preparing capture. The phone must not wait for a blank frame.
		try {
			emitLiveState(session);
			await retargetLiveStream(session);
			return emitLiveState(session);
		} catch (error) {
			session.live = undefined;
			syncBackgroundThrottling(session);
			if (!session.visible) applySessionBounds(session, activeEntry(session));
			throw error;
		}
	}

	function detachLiveStream(session: BrowserSessionEntry): Promise<void> | undefined {
		if (!session.live?.sink) return undefined;
		if (session.live.recording) {
			// The recording keeps the capture; only the phone leaves it.
			session.live.streamId = undefined;
			session.live.sink = undefined;
			session.live.lastStateKey = undefined;
			return undefined;
		}
		return stopCapture(session);
	}

	// Stop the page's frame capture and park its view as no one is watching.
	function stopCapture(session: BrowserSessionEntry): Promise<void> | undefined {
		if (!session.live) return undefined;
		const live = session.live;
		session.live = undefined;
		live.tabId = undefined;
		const screencast = live.screencast;
		live.screencast = undefined;
		syncBackgroundThrottling(session);
		// The last tab may have closed while the page was captured.
		if (!session.visible && session.tabs.size) applySessionBounds(session, activeEntry(session));
		return screencast?.stop();
	}

	async function stopLiveStream(sessionId: string, streamId: number): Promise<void> {
		const viewId = viewIdsBySessionId.get(sessionId);
		const session = viewId ? entries.get(viewId) : undefined;
		if (!session || session.live?.streamId !== streamId) return;
		await detachLiveStream(session);
	}

	function stopAllLiveStreams(): Promise<void> {
		// Detach every sink synchronously before awaiting CDP. A replacement link
		// can connect immediately, but it must never observe stale ownership from
		// the link that just disappeared.
		const stops: Promise<void>[] = [];
		for (const session of entries.values()) {
			const stop = detachLiveStream(session);
			if (stop) stops.push(stop);
		}
		return Promise.all(stops).then(() => undefined);
	}

	function assertRemoteWritable(session: BrowserSessionEntry, scrollOnly = false): void {
		if (!session.live?.sink) throw browserError("BROWSER_REMOTE_NOT_VIEWED", "Remote browser stream is not active");
		if (session.agentBrowserCommands > 0 || session.profileSwitching) {
			throw browserError("BROWSER_REMOTE_READ_ONLY", "Browser control is temporarily read-only while the agent is active");
		}
		// Scrolling has no target to fight over, so a phone can always scroll the
		// page it is watching. Everything else yields to an active desktop user.
		if (
			!scrollOnly &&
			session.visible &&
			windowOf(session).isFocused?.() !== false &&
			windowOf(session).isMinimized?.() !== true &&
			lastFocusedViewId === session.viewId
		) {
			throw browserError("BROWSER_REMOTE_READ_ONLY", "Desktop browser control is active");
		}
	}

	async function handleRemoteInput(sessionId: string, input: BrowserRemoteInput): Promise<void> {
		const session = await ensureSessionReady(sessionId);
		const scrollOnly = input.kind === "wheel";
		assertRemoteWritable(session, scrollOnly);
		await queueNativeOperation(session, async () => {
			assertRemoteWritable(session, scrollOnly);
			const entry = activeEntry(session);
			await entry.ready;
			session.live?.screencast?.requestFrame();
			const bounds = liveViewport(session);
			if (input.kind === "pointer") {
				if (!Number.isFinite(input.x) || !Number.isFinite(input.y) || input.x < 0 || input.x > 1 || input.y < 0 || input.y > 1) {
					throw browserError("INVALID_ARGUMENT", "Pointer coordinates are invalid");
				}
				entry.view.webContents.sendInputEvent({
					type: input.phase === "move" ? "mouseMove" : input.phase === "down" ? "mouseDown" : "mouseUp",
					x: Math.round(input.x * Math.max(1, bounds.width - 1)),
					y: Math.round(input.y * Math.max(1, bounds.height - 1)),
					button: input.button ?? "left",
					clickCount: input.phase === "move" ? undefined : 1,
				} as never);
				return;
			}
			if (input.kind === "wheel") {
				if (!Number.isFinite(input.deltaX) || !Number.isFinite(input.deltaY)) throw browserError("INVALID_ARGUMENT", "Wheel delta is invalid");
				// Native window input depends on a visible, focused surface. CDP
				// targets this page even while its view or owning window is hidden.
				await ensureDebugger(entry);
				await entry.view.webContents.debugger!.sendCommand("Input.dispatchMouseEvent", {
					type: "mouseWheel",
					x: Math.round(bounds.width / 2),
					y: Math.round(bounds.height / 2),
					// Electron wheel deltas have the opposite sign to CDP deltas.
					deltaX: -Math.max(-2_000, Math.min(2_000, input.deltaX)),
					deltaY: -Math.max(-2_000, Math.min(2_000, input.deltaY)),
				});
				return;
			}
			if (input.kind === "text") {
				if (typeof input.value !== "string" || Buffer.byteLength(input.value, "utf8") > 16 << 10) throw browserError("INVALID_ARGUMENT", "Text input is invalid");
				await ensureDebugger(entry);
				await entry.view.webContents.debugger!.sendCommand("Input.insertText", { text: input.value });
				return;
			}
			if (input.key.length > 64 || input.code.length > 64) throw browserError("INVALID_ARGUMENT", "Key input is invalid");
			const modifiers = (input.modifiers ?? []).filter((value) => ["shift", "control", "alt", "meta"].includes(value));
			if (modifiers.length !== (input.modifiers ?? []).length || (modifiers.includes("meta") && ["q", "w"].includes(input.key.toLowerCase()))) {
				throw browserError("INVALID_ARGUMENT", "Key combination is not allowed");
			}
			entry.view.webContents.sendInputEvent({
				type: input.phase === "down" ? "keyDown" : "keyUp",
				keyCode: input.key,
				modifiers,
			} as never);
		});
	}

	async function handleRemoteNavigation(sessionId: string, input: BrowserRemoteNavigation): Promise<void> {
		const session = await ensureSessionReady(sessionId);
		assertRemoteWritable(session);
		await withBrowserOperation(session, async () => {
			const entry = activeEntry(session);
			switch (input.action) {
				case "open": {
					const raw = input.url?.trim();
					if (!raw) throw browserError("URL_REQUIRED", "url is required");
					await navigateEntry(entry, normalizeAgentBrowserURL(raw));
					break;
				}
				case "back": entry.view.webContents.goBack(); break;
				case "forward": entry.view.webContents.goForward(); break;
				case "reload": entry.view.webContents.reload(); break;
				case "stop": entry.view.webContents.stop(); break;
				default: throw browserError("INVALID_ARGUMENT", "Navigation action is unsupported");
			}
			emitLiveState(session);
		});
	}

	// The desktop panel only opens a session's preview once it is mounted. A
	// phone that starts watching first would otherwise stream an empty browser,
	// so seed its initial unused tab once. Later blank tabs belong to the user.
	async function openLivePreview(sessionId: string, url: string): Promise<void> {
		const viewId = viewIdsBySessionId.get(sessionId);
		const session = viewId ? entries.get(viewId) : undefined;
		const target = url.trim();
		if (!session?.live || !session.livePreviewPending || !target) return;
		if (session.agentBrowserCommands > 0 || session.profileSwitching) return;
		const current = activeEntry(session);
		if (!isBlankBrowserEntry(current) || current.pendingNavigation) {
			session.livePreviewPending = false;
			return;
		}
		await withBrowserOperation(session, async () => {
			const entry = activeEntry(session);
			if (!session.live?.sink || !session.livePreviewPending || !isBlankBrowserEntry(entry) || entry.pendingNavigation) return;
			session.livePreviewPending = false;
			await navigateEntry(entry, normalizeAgentBrowserURL(target));
			emitLiveState(session);
		});
	}

	async function handleRemoteTab(sessionId: string, input: BrowserRemoteTabAction): Promise<void> {
		const session = await ensureSessionReady(sessionId);
		assertRemoteWritable(session);
		switch (input.action) {
			case "new": await openUserTab(session, input.url); break;
			case "select": activateTab(session, stringArg(input as unknown as Record<string, unknown>, "tabId", "TAB_ID_REQUIRED", "tabId is required")); break;
			case "close": closeTab(session, input.tabId); break;
			default: throw browserError("INVALID_ARGUMENT", "Tab action is unsupported");
		}
		emitLiveState(session);
	}

  return {
    execute: async (sessionId, action, args = {}, signal) => {
      throwIfAborted(signal);
      if (!sessionId.trim())
        throw browserError("INVALID_ARGUMENT", "sessionId is required");
      if (action === "__destroy-session") {
        const viewId = viewIdsBySessionId.get(sessionId);
        await options.agentBrowserRuntime?.closeSession(sessionId);
        options.credentialFiller?.forget(sessionId);
        if (viewId) destroy(viewId);
        return { destroyed: Boolean(viewId) };
      }
      if (action === "profile") return agentProfileResult(sessionId);
      const session = await ensureSessionReady(sessionId);
      if (session.profileSwitching) {
        throw browserError(
          "BROWSER_PROFILE_SWITCHING",
          "Browser profile switching is in progress",
        );
      }
      if (!session.tabs.size && action === "tabs") return agentTabsResult(session);
      // Recording watches the page rather than acting on it: no agent activity.
      if (action.startsWith("record-")) return recordingAction(session, action, args);
      // While the shown document holds a filled secret, a selector that tests
      // a value would leak it one match at a time; refuse it up front.
      if (
        options.credentialFiller &&
        session.tabs.size &&
        action !== "fill-secret" &&
        action !== "login" &&
        action !== "vault-describe"
      ) {
        const probed = options.credentialFiller.selectorProbeBlocked(
          sessionId,
          vaultDocumentKey(agentEntry(session)),
          args,
        );
        if (probed) throw browserError("BROWSER_SECRET_FIELD_LOCKED", probed);
      }
      const commandId = randomUUID();
      // Set when this command's result carries the pending `retargeted` notice.
      let reportedRetarget = false;
      setAgentBrowserActivity(session, action, true, commandId, "started");
      // Branches return pending work (runNative, network capture setup). The
      // command stays active, and its pages unthrottled, until that settles.
      const run = async (): Promise<unknown> => {
        if (!session.tabs.size) {
          if (action === "tab-new") {
            const url = typeof args.url === "string" && args.url.trim()
              ? normalizeAgentBrowserURL(args.url)
              : undefined;
            await openUserTab(session, url);
            session.agentTargetTabId = session.activeTabId;
            return agentTabResult(agentEntry(session), true);
          }
          await openTab(session, undefined, true);
        }
        // Set once, for this command: the agent's tab closed since its last
        // command, so it now acts on the tab in front.
        bindAgentTarget(session);
        const actionTarget = (targetEntry: BrowserEntry) => {
          if (!session.agentRetargetPending) return agentActionTarget(targetEntry);
          reportedRetarget = true;
          return { ...agentActionTarget(targetEntry), retargeted: true as const };
        };
        const entry = agentEntry(session);
        const approvalBinding = parseApprovalBinding(args.approvalBinding);
        const runNative = async (
          nativeAction: string,
          nativeArgs: Record<string, unknown> = {},
          nativeSignal: AbortSignal | undefined = signal,
          // Runs in the queued operation right before dispatch, against the
          // tab the action will reach; throw to refuse it.
          beforeDispatch?: (target: BrowserEntry) => Promise<void>,
        ): Promise<
          Record<string, unknown> & {
            target: { tabId: string; url: string; origin: string };
          }
        > => {
          if (!options.agentBrowserRuntime) {
            throw browserError(
              "BROWSER_AUTOMATION_UNAVAILABLE",
              "Browser automation runtime is unavailable",
            );
          }
          return queueNativeOperation(
            session,
            async () => {
              await ensureNativeActiveTab(session, nativeSignal, nativeAction.startsWith("tab-"));
              const targetEntry = agentEntry(session);
              const targetTabId = targetEntry.tabId;
              await targetEntry.ready;
              await keepAgentTabPainted(session, targetEntry);
              await beforeDispatch?.(targetEntry);
              // An approved action may only land on the tab, document, and (for
              // act) element the user approved; checked in the same queued
              // operation that dispatches it.
              // An approved dialog accept names the tab whose dialog the user
              // saw; another tab can show the very same text.
              if (
                nativeAction === "dialog" &&
                typeof nativeArgs.dialogTab === "string" &&
                nativeArgs.dialogTab !== targetEntry.tabId
              ) {
                throw browserError(
                  "BROWSER_TARGET_CHANGED",
                  "The active tab changed while the action waited for approval, so this dialog is not the one the user approved. Check the dialog and try again.",
                );
              }
              let pressGuarded = false;
              if (approvalBinding && APPROVAL_BOUND_ACTIONS.has(nativeAction)) {
                const ref = typeof nativeArgs.ref === "string" ? nativeArgs.ref.replace(/^@/, "") : undefined;
                if (
                  approvalBinding.tabId !== targetEntry.tabId ||
                  approvalBinding.document !== targetEntry.documentGeneration ||
                  (approvalBinding.ref !== undefined && ref !== undefined && approvalBinding.ref !== ref)
                ) {
                  throw browserError(
                    "BROWSER_TARGET_CHANGED",
                    "The page changed while the action waited for approval, so it no longer acts on what the user approved. Take a new snapshot and try again.",
                  );
                }
                // Enter lands on whatever has focus: it must still be the
                // element the user approved.
                if (nativeAction === "press" && approvalBinding.focus) {
                  const focused = await targetEntry.view.webContents
                    .executeJavaScriptInIsolatedWorld(APPROVAL_DESCRIBE_WORLD_ID, [{ code: APPROVAL_FOCUS_SCRIPT }])
                    .catch(() => "");
                  if (focused !== approvalBinding.focus) {
                    throw browserError(
                      "BROWSER_TARGET_CHANGED",
                      "Focus moved while the action waited for approval, so Enter would not reach what the user approved. Focus the field again and retry.",
                    );
                  }
                  // Page script can still move focus before agent-browser
                  // delivers the key: a page-side guard cancels a key that
                  // lands anywhere but the approved element.
                  pressGuarded = await targetEntry.view.webContents
                    .executeJavaScriptInIsolatedWorld(APPROVAL_DESCRIBE_WORLD_ID, [
                      { code: approvalArmPressScript(approvalBinding.focus) },
                    ])
                    .then(() => true, () => false);
                }
              }
              if (targetTabId !== session.activeTabId)
                await emulateAgentFocus(targetEntry);
              const targetBeforeAction = actionTarget(targetEntry);
              let result: Record<string, unknown>;
              if (nativeAction === "tab-select") {
                // A failed selection may still have changed the native target.
                // Require fresh synchronization before the next page action.
                session.nativeActiveTabId = undefined;
              }
              // The tab agent-browser creates for the agent's `tab new` is
              // the agent's: createTarget opens it behind the person's tab.
              if (nativeAction === "tab-new") session.agentOpeningTab = true;
              try {
                result = await options.agentBrowserRuntime!.runAction(
                  sessionId,
                  nativeAction,
                  nativeArgs,
                  agentBrowserTargets(session),
                  nativeSignal,
                );
              } catch (error) {
                if (
                  nativeAction === "tab-select" &&
                  isAgentBrowserCommandFailure(error)
                ) {
                  const requestedTabId =
                    typeof nativeArgs.tabId === "string"
                      ? nativeArgs.tabId
                      : targetTabId;
                  throw browserError(
                    "BROWSER_TARGET_MISMATCH",
                    `Browser automation could not target Orchestrator tab ${requestedTabId}`,
                  );
                }
                throw error;
              } finally {
                session.agentOpeningTab = false;
              }
              if (pressGuarded) {
                // An Enter that opened a dialog leaves the page unable to
                // answer: wait briefly, and rely on the guard ending itself.
                const guard = (await Promise.race([
                  targetEntry.view.webContents
                    .executeJavaScriptInIsolatedWorld(APPROVAL_DESCRIBE_WORLD_ID, [{ code: APPROVAL_DISARM_PRESS_SCRIPT }])
                    .catch(() => undefined),
                  new Promise((resolve) => setTimeout(resolve, 500)),
                ])) as { mismatch?: boolean } | undefined;
                if (guard?.mismatch === true) {
                  throw browserError(
                    "BROWSER_TARGET_CHANGED",
                    "Focus moved before the approved Enter landed, so it was held back and nothing was pressed. Focus the field again and retry.",
                  );
                }
              }
              if (
                nativeAction === "tab-select" &&
                typeof nativeArgs.tabId === "string"
              ) {
                session.nativeActiveTabId = nativeArgs.tabId;
                const requestedEntry = session.tabs.get(nativeArgs.tabId);
                // The agent's selection moves the agent, never the tab the
                // person has in front.
                if (requestedEntry && requestedEntry.agentTab === undefined)
                  session.agentTargetTabId = nativeArgs.tabId;
              }
              if (nativeAction === "tab-new" || nativeAction === "tab-close") {
                session.nativeActiveTabId = undefined;
              }
              if (nativeAction.startsWith("tab-") || nativeAction === "frame")
                session.snapshotDeltaBaseline = undefined;
              if (nativeAction.startsWith("tab-"))
                await ensureNativeActiveTab(session, nativeSignal, true);
              // A tab the agent just moved to gets drawing now, not on its next
              // command: a new one is shown for a moment first.
              if (nativeAction === "tab-new" || nativeAction === "tab-select")
                await keepAgentTabPainted(session, agentEntry(session));
              const targetAfterAction = session.tabs.get(targetTabId);
              return {
                ...result,
                target: targetAfterAction
                  ? actionTarget(targetAfterAction)
                  : targetBeforeAction,
              };
            },
            nativeSignal,
          );
        };
        switch (action) {
          case "open": {
            const url = stringArg(
              args,
              "url",
              "URL_REQUIRED",
              "url is required",
            );
            const result = await runNative(action, {
              url: normalizeAgentBrowserURL(url),
            });
            const targetEntry = session.tabs.get(result.target.tabId);
            if (!targetEntry) {
              throw browserError(
                "BROWSER_TARGET_UNAVAILABLE",
                `Browser target Orchestrator tab ${result.target.tabId} is unavailable`,
              );
            }
            const navState =
              targetEntry.tabId === session.activeTabId
                ? pushNavState(options, targetEntry)
                : readNavState(targetEntry);
            return { ...agentNavState(navState), target: result.target };
          }
          case "snapshot": {
            const interactive = Boolean(args.interactive);
            if (args.delta === true) {
              const tabId = agentTargetId(session);
              const baseline = session.snapshotDeltaBaseline;
              const current =
                baseline &&
                baseline.tabId === tabId &&
                baseline.interactive === interactive
                  ? baseline
                  : undefined;
              const request = async (full: boolean) => {
                const result = await runNative(action, {
                  interactive,
                  delta: true,
                  ...(full ? { full: true } : {}),
                });
                return {
                  delta: parseSnapshotDelta(result.snapshot),
                  boundary: result._boundary,
                };
              };
              let full = args.full === true || !current;
              let response = await request(full);
              if (
                !full &&
                response.delta.kind !== "full" &&
                response.delta.baseRevision !== current?.revision
              ) {
                full = true;
                response = await request(true);
              }
              if (full && response.delta.kind !== "full") {
                throw browserError(
                  "BROWSER_AUTOMATION_INVALID_OUTPUT",
                  "Browser snapshot delta output was invalid",
                );
              }
              // Anything that invalidated the baseline while this snapshot was in
              // flight (a background tab closing, a profile switch) must win over
              // a response captured before it.
              session.snapshotDeltaBaseline =
                agentTargetId(session) === tabId &&
                session.snapshotDeltaBaseline === baseline
                  ? { tabId, interactive, revision: response.delta.revision }
                  : undefined;
              return {
                ...response.delta,
                ...(response.boundary ? { _boundary: response.boundary } : {}),
                untrustedExternalContent: true,
              };
            }
            session.snapshotDeltaBaseline = undefined;
            const result = await runNative(action, { interactive });
            if (typeof result.snapshot !== "string") {
              throw browserError(
                "BROWSER_AUTOMATION_INVALID_OUTPUT",
                "Browser snapshot output was invalid",
              );
            }
            return {
              text: result.snapshot,
              refs: result.refs,
              ...(result._boundary ? { _boundary: result._boundary } : {}),
              target: result.target,
              untrustedExternalContent: true,
            };
          }
          case "act": {
            const instruction = stringArg(
              args,
              "instruction",
              "INVALID_ARGUMENT",
              "instruction is required",
            );
            // An approval whose description matched no element approved none:
            // a later match would act on something the user never saw.
            if (approvalBinding && !approvalBinding.ref) {
              throw browserError(
                "BROWSER_TARGET_CHANGED",
                "The user approved this action before Orchestrator could find the element it acts on. Take a new snapshot and try again.",
              );
            }
            const postcondition = actionPostcondition(args);
            const verb =
              typeof args.action === "string" && args.action.trim()
                ? args.action.trim()
                : "click";
            if (!ACT_VERBS.has(verb)) {
              throw browserError(
                "INVALID_ARGUMENT",
                `Unsupported act verb: ${verb}`,
              );
            }
            const value =
              verb === "fill" || verb === "type"
                ? stringArg(
                    args,
                    "value",
                    "INVALID_ARGUMENT",
                    "value is required",
                    true,
                  )
                : undefined;
            const nth =
              typeof args.nth === "number" && Number.isFinite(args.nth)
                ? Math.trunc(args.nth)
                : undefined;
            const nativeArgsForRef = (ref: string) =>
              value !== undefined ? { ref, text: value } : { ref };
            const snapshotOnce = async (): Promise<{
              text: string;
              refs: unknown;
            }> => {
              const result = await runNative("snapshot", { interactive: true });
              if (typeof result.snapshot !== "string") {
                throw browserError(
                  "BROWSER_AUTOMATION_INVALID_OUTPUT",
                  "Browser snapshot output was invalid",
                );
              }
              return { text: result.snapshot, refs: result.refs };
            };
            const unresolved = (
              outcome: "ambiguous" | "no-match",
              candidates: unknown,
              snapshot: string,
            ) => {
              // These outcomes hand the agent a tree of their own, so a later
              // delta must not be measured against the one it replaced.
              session.snapshotDeltaBaseline = undefined;
              return {
                outcome,
                instruction,
                ...(outcome === "ambiguous" ? { candidates } : {}),
                snapshot,
                untrustedExternalContent: true as const,
              };
            };
            let inputWasDispatched = false;
            const performMatchedAction = async (
              candidate: ActCandidate,
              retried: boolean,
              beforeSnapshot: string,
            ) => {
              const actionEntry = agentEntry(session);
              const before = actionFacts(actionEntry);
              const generations = {
                documentGeneration: actionEntry.documentGeneration,
                navigationGeneration: actionEntry.navigationGeneration,
                blockedNavigationGeneration:
                  actionEntry.blockedNavigationGeneration,
              };
              // URL/text expectations can already be true before the input is
              // dispatched. Capture that fact first so an immediately successful
              // native wait is not misreported as an application effect caused by
              // this action.
              const postconditionWasSatisfied = postcondition
                ? await actionPostconditionSatisfiedBeforeDispatch(
                    postcondition,
                    actionEntry,
                    runNative,
                  )
                : false;
              const result = await runNative(
                verb,
                nativeArgsForRef(candidate.ref),
              );
              inputWasDispatched = true;
              const observed = postcondition
                ? await observeActionPostcondition(
                    postcondition,
                    session,
                    actionEntry,
                    generations,
                    beforeSnapshot,
                    postconditionWasSatisfied,
                    result,
                    runNative,
                    signal,
                  )
                : undefined;
              const resultEntry = agentEntry(session);
              const navigation =
                resultEntry.tabId !== actionEntry.tabId ||
                actionEntry.navigationGeneration >
                  generations.navigationGeneration
                  ? { status: "observed" }
                  : actionEntry.blockedNavigationGeneration >
                      generations.blockedNavigationGeneration
                    ? { status: "cancelled", reason: "beforeunload" }
                    : { status: "not-observed" };
              return {
                // "matched" remains element-resolution status. inputDispatched and
                // postcondition report the distinct action/application outcomes.
                outcome: "matched",
                resolvedRef: candidate.ref,
                candidate,
                result,
                inputDispatched: true,
                before,
                after: actionFacts(resultEntry),
                navigation,
                ...(observed ? { postcondition: observed } : {}),
                retried,
                untrustedExternalContent: true,
              };
            };

            const snapshot1 = await snapshotOnce();
            const match1 = matchInstruction(instruction, snapshot1.refs, {
              nth,
            });
            if (match1.outcome !== "matched")
              return unresolved(
                match1.outcome,
                "candidates" in match1 ? match1.candidates : undefined,
                snapshot1.text,
              );

            try {
              return await performMatchedAction(
                match1.candidate,
                false,
                snapshot1.text,
              );
            } catch (error) {
              // Element attributes/positions on real pages shift between the
              // snapshot that resolved a ref and the action that uses it, going
              // stale — this is the one case worth a single automatic retry
              // (re-snapshot, re-match the *original* instruction, try once
              // more) rather than making the agent notice and redo the whole
              // snapshot->click chain itself, which is the entire point of this
              // primitive. Any other failure, or a second stale ref, rethrows as
              // itself — an honest failure beats silently doing nothing on a
              // mutating action, and this must not become an unbounded loop
              // (mirrors ensureNativeActiveTab's "retry once, then surface
              // reality" convention elsewhere in this file).
              // A stale-ref failure is known to happen before dispatch. Once the
              // native action resolves, no observation failure may replay a
              // potentially non-idempotent action.
              if (inputWasDispatched || !isStaleReferenceError(error))
                throw error;
              const snapshot2 = await snapshotOnce();
              const match2 = matchInstruction(instruction, snapshot2.refs, {
                nth,
              });
              if (match2.outcome !== "matched") {
                return unresolved(
                  match2.outcome,
                  "candidates" in match2 ? match2.candidates : undefined,
                  snapshot2.text,
                );
              }
              return performMatchedAction(
                match2.candidate,
                true,
                snapshot2.text,
              );
            }
          }
          case "click":
            if (args.human === true) assertPanelPainted(session);
            return runNative(action, {
              ref: stringArg(
                args,
                "ref",
                "REFERENCE_REQUIRED",
                "ref is required",
              ),
              ...(args.human === true ? { human: true } : {}),
            }, signal, args.human === true ? async () => assertPanelPainted(session) : undefined);
          case "dblclick":
          case "focus":
          case "hover":
          case "highlight":
          case "scrollintoview":
          case "check":
          case "uncheck":
            return runNative(action, {
              ref: stringArg(
                args,
                "ref",
                "REFERENCE_REQUIRED",
                "ref is required",
              ),
            });
          case "fill":
          case "type":
            return runNative(action, {
              ref: stringArg(
                args,
                "ref",
                "REFERENCE_REQUIRED",
                "ref is required",
              ),
              text: stringArg(
                args,
                "text",
                "INVALID_ARGUMENT",
                "text is required",
                true,
              ),
            });
          case "press": {
            // Backspace or Delete in a filled field would leave a value the
            // redactor no longer recognises; such keys never reach it.
            // Checked now as a fast failure, and again in the queue right
            // before the key goes out: a queued focus can move into the field.
            const refuseIfFilledFieldFocused = async (pressed: BrowserEntry) => {
              const locked = await options.credentialFiller?.keyPressBlocked(
                sessionId,
                vaultDocumentKey(pressed),
                vaultCdp(pressed),
              );
              if (locked) throw browserError("BROWSER_SECRET_FIELD_LOCKED", locked);
            };
            await refuseIfFilledFieldFocused(agentEntry(session));
            return runNative(
              action,
              {
                key: stringArg(
                  args,
                  "key",
                  "INVALID_ARGUMENT",
                  "key is required",
                ),
              },
              signal,
              refuseIfFilledFieldFocused,
            );
          }
          case "drag":
            if (args.human === true) assertPanelPainted(session);
            return runNative(action, {
              ref: stringArg(
                args,
                "ref",
                "REFERENCE_REQUIRED",
                "ref is required",
              ),
              targetRef: stringArg(
                args,
                "targetRef",
                "REFERENCE_REQUIRED",
                "target ref is required",
              ),
              ...(args.human === true ? { human: true } : {}),
            }, signal, args.human === true ? async () => assertPanelPainted(session) : undefined);
          case "unhighlight":
            return agentURLResult(await unhighlightEntry(entry));
          case "tabs":
            return agentTabsResult(session);
          case "tab-new": {
            const url =
              typeof args.url === "string" && args.url.trim()
                ? normalizeAgentBrowserURL(args.url)
                : undefined;
            await runNative(action, { url });
            return agentTabResult(agentEntry(session), true);
          }
          case "tab-select": {
            await runNative(action, {
              tabId: stringArg(
                args,
                "tabId",
                "TAB_ID_REQUIRED",
                "tabId is required",
              ),
            });
            return agentTabResult(agentEntry(session), true);
          }
          case "tab-close": {
            const tabId =
              typeof args.tabId === "string" && args.tabId.trim()
                ? args.tabId.trim()
                : agentTargetId(session);
            if (session.tabs.size === 1) {
              throw browserError(
                "CANNOT_CLOSE_LAST_TAB",
                "The only browser tab cannot be closed",
              );
            }
            const closing = session.tabs.get(tabId);
            if (!closing)
              throw browserError(
                "TAB_NOT_FOUND",
                `Browser tab ${tabId} does not exist`,
              );
            await closing.driver().close(signal);
            // The agent closed its own tab: its next command takes the tab in
            // front without reporting `retargeted` (that means the person
            // closed it).
            if (session.agentTargetTabId === tabId) session.agentTargetTabId = undefined;
            return { closedTabId: tabId, ...agentTabsResult(session) };
          }
          case "scroll":
            return runNative(action, {
              direction: stringArg(
                args,
                "direction",
                "INVALID_ARGUMENT",
                "direction is required",
              ),
              amount: numberArg(args.amount, 1, 5_000) || 600,
            });
          case "select":
            return runNative(action, {
              ref: stringArg(
                args,
                "ref",
                "REFERENCE_REQUIRED",
                "ref is required",
              ),
              value: stringArg(
                args,
                "value",
                "INVALID_ARGUMENT",
                "value is required",
                true,
              ),
            });
          case "get": {
            const property = stringArg(
              args,
              "property",
              "INVALID_ARGUMENT",
              "property is required",
            );
            const result = await runNative(action, {
              property,
              ref:
                typeof args.ref === "string" && args.ref.trim()
                  ? args.ref
                  : undefined,
            });
            const value = result.value ?? result[property];
            const safeValue =
              property === "url"
                ? sanitizeBrowserURL(String(value ?? ""))
                : property === "title"
                  ? sanitizeBrowserTitle(String(value ?? ""))
                  : value;
            return {
              ...result,
              ...(property === "url" || property === "title"
                ? { [property]: safeValue }
                : {}),
              value: safeValue,
            };
          }
          case "wait":
            return runNative(action, args);
          case "frame":
          case "dialog":
            return runNative(action, args);
          case "devtools-open":
          case "devtools-close": {
            const operation = action.slice(
              "devtools-".length,
            ) as BrowserDevToolsInput["operation"];
            return devtoolsAction(session, operation);
          }
          case "screenshot": {
            // A typed 2FA code may be visible in this tab's document. Checked
            // now as a fast failure, and again for the tab the queued capture
            // actually reads, since a tab switch can happen while it waits.
            const refuseIfCodeOnScreen = async (shown: BrowserEntry) => {
              const filler = options.credentialFiller;
              if (!filler) return;
              const blocked = await filler.screenshotBlocked(sessionId, vaultDocumentKey(shown), vaultCdp(shown));
              if (blocked) throw browserError("BROWSER_SECRET_ON_SCREEN", blocked);
            };
            await refuseIfCodeOnScreen(agentEntry(session));
            if (!options.agentBrowserRuntime) {
              throw browserError(
                "BROWSER_AUTOMATION_UNAVAILABLE",
                "Browser automation runtime is unavailable",
              );
            }
            return queueNativeOperation(
              session,
              async () => {
                await ensureNativeActiveTab(session, signal);
                const targetEntry = agentEntry(session);
                await targetEntry.ready;
                await keepAgentTabPainted(session, targetEntry);
                await refuseIfCodeOnScreen(targetEntry);
                try {
                  const result = await options.agentBrowserRuntime!.screenshot(
                    sessionId,
                    agentBrowserTargets(session),
                    signal,
                    { annotate: args.annotate === true },
                  );
                  return { ...result, target: actionTarget(targetEntry) };
                } catch (error) {
                  if (!isAgentBrowserTimeout(error)) throw error;
                  const image = await captureScreenshotFallback(targetEntry, signal);
                  if (image.isEmpty()) {
                    throw browserError("SCREENSHOT_UNAVAILABLE", "The browser page could not be captured");
                  }
                  const png = image.toPNG();
                  if (png.length > MAX_SCREENSHOT_BYTES) {
                    throw browserError("SCREENSHOT_UNAVAILABLE", "Browser screenshot exceeded Orchestrator's size limit");
                  }
                  const { width, height } = image.getSize();
                  return {
                    data: png.toString("base64"),
                    width,
                    height,
                    target: actionTarget(targetEntry),
                    untrustedExternalContent: true as const,
                  };
                }
              },
              signal,
            );
          }
          case "network-start":
            // A viewer tab shows the agent browser's page; it is not a page
            // agent-browser drives, so its capture would not be the agent's.
            if (entry.agentTab !== undefined)
              throw browserError(
                "BROWSER_TARGET_MISMATCH",
                `Browser automation could not target Orchestrator tab ${entry.tabId}`,
              );
            return startNetworkCapture(
              session,
              entry,
              networkDurationArg(args.durationSeconds),
              () => syncBackgroundThrottling(session),
            );
          case "network-status":
            return networkCaptureStatus(networkEntryFor(session));
          case "network-list":
            return networkCaptureResult(networkEntryFor(session));
          case "network-stop":
            return stopNetworkCapture(networkEntryFor(session), "stopped");
          case "network-clear":
            return clearNetworkCapture(networkEntryFor(session));
          case "vault-describe":
          case "fill-secret":
          case "login": {
            const filler = options.credentialFiller;
            if (!filler) {
              throw browserError("BROWSER_VAULT_UNAVAILABLE", "The credential vault is unavailable");
            }
            // The daemon always stamps the session's project; "" is a
            // standalone session, which may use only all-projects items.
            if (typeof args.projectId !== "string") {
              throw browserError("BROWSER_VAULT_UNAVAILABLE", "Credential fills need the daemon's project scope");
            }
            const projectId = args.projectId;
            const optional = (key: string) =>
              typeof args[key] === "string" && args[key] ? (args[key] as string) : undefined;
            const describedAction = action === "vault-describe" ? optional("action") : action;
            const field = args.field;
            if (describedAction === "fill-secret" && field !== "username" && field !== "password" && field !== "totp") {
              throw browserError("INVALID_ARGUMENT", "field must be username, password, or totp");
            }
            if (describedAction === "fill-secret" && !optional("itemId")) {
              throw browserError("INVALID_ARGUMENT", "item is required");
            }
            // fill-secret types into the field at <ref>: focus it first so the
            // filler checks that exact element (type, visibility, frame origin).
            if (action === "fill-secret") {
              await runNative("focus", {
                ref: stringArg(args, "ref", "REFERENCE_REQUIRED", "ref is required"),
              });
            }
            const target = agentEntry(session);
            await ensureDebugger(target);
            const fillTarget = {
              cdp: target.view.webContents.debugger,
              sessionId,
              projectId,
              pageURL: () => target.view.webContents.getURL(),
              pageTitle: () => target.view.webContents.getTitle(),
              documentKey: () => `${target.tabId}:${target.documentGeneration}`,
              signal,
              approvedOrigin: optional("approvedOrigin"),
              requestedOrigin: optional("origin"),
            };
            // Probe, verify and insert run in the session's operation queue, like
            // every other agent action: nothing else can move focus between
            // the verification and the insert.
            return queueNativeOperation<unknown>(
              session,
              () => {
                if (action === "vault-describe") {
                  return filler.describe(fillTarget, { action: describedAction ?? "login", itemId: optional("itemId") });
                }
                if (action === "fill-secret") {
                  return filler.fillSecret(fillTarget, {
                    itemId: optional("itemId")!,
                    field: field as "username" | "password" | "totp",
                  });
                }
                return filler.login(fillTarget, { itemId: optional("itemId") });
              },
              signal,
            );
          }
          case "console":
            return normalizeNativeMessages(await runNative(action), action);
          case "errors": {
            const native = normalizeNativeMessages(
              await runNative(action),
              action,
            );
            return {
              ...native,
              messages: [...native.messages, ...browserSignalMessages(session)],
            };
          }
          case "describe": {
            // Internal: the daemon's approval gate asks what a click, act,
            // or Enter would act on before it lets the action run.
            const describeEntry = agentEntry(session);
            await describeEntry.ready;
            const contents = describeEntry.view.webContents;
            const describeDocument = describeEntry.documentGeneration;
            const described = await describePanelApprovalTarget({
              action: typeof args.action === "string" ? args.action : "",
              image: args.image === true,
              ref: typeof args.ref === "string" ? args.ref : undefined,
              instruction:
                typeof args.instruction === "string" ? args.instruction : undefined,
              nth:
                typeof args.nth === "number" && Number.isFinite(args.nth)
                  ? Math.trunc(args.nth)
                  : undefined,
              snapshot: async () => {
                const result = await runNative("snapshot", { interactive: true });
                // The facts below come from describeEntry; a snapshot of
                // another tab must not be merged with them.
                if (result.target.tabId !== describeEntry.tabId) {
                  throw browserError(
                    "BROWSER_TARGET_MISMATCH",
                    "The active tab changed while describing the action",
                  );
                }
                return { refs: result.refs };
              },
              page: {
                url: contents.getURL(),
                title: contents.getTitle(),
                evaluate: (code) =>
                  contents.executeJavaScriptInIsolatedWorld(APPROVAL_DESCRIBE_WORLD_ID, [{ code }]),
                capture: async (rect) => {
                  let timer: ReturnType<typeof setTimeout> | undefined;
                  const bounded = new Promise<undefined>((resolve) => {
                    timer = setTimeout(() => resolve(undefined), APPROVAL_CAPTURE_TIMEOUT_MS);
                    signal?.addEventListener("abort", () => resolve(undefined), { once: true });
                  });
                  try {
                    const image = await Promise.race([contents.capturePage(rect), bounded]);
                    return !image || image.isEmpty() ? undefined : image.toPNG().toString("base64");
                  } finally {
                    if (timer) clearTimeout(timer);
                  }
                },
              },
            });
            // The facts, image, and binding must all be of one document: if
            // the tab moved on while they were read, discard them and let the
            // daemon ask for a fresh read.
            if (
              agentEntry(session) !== describeEntry ||
              describeEntry.documentGeneration !== describeDocument
            ) {
              throw browserError(
                "BROWSER_TARGET_CHANGED",
                "The page changed while Orchestrator was reading it. Take a new snapshot and try again.",
              );
            }
            const boundRef =
              described.resolvedRef ??
              (typeof args.ref === "string" ? args.ref.replace(/^@/, "") : undefined);
            return {
              ...described,
              binding: {
                tabId: describeEntry.tabId,
                document: describeDocument,
                ...(boundRef ? { ref: boundRef } : {}),
                ...(described.focus ? { focus: described.focus } : {}),
              },
            };
          }
          default:
            throw browserError(
              "INVALID_ARGUMENT",
              `Unsupported browser action: ${action}`,
            );
        }
      };
      try {
        const result = await run();
        // Delivered: only a successful result that carried it clears the notice.
        if (reportedRetarget) session.agentRetargetPending = false;
        const filler = options.credentialFiller;
        if (!filler) return result;
        // Mask by element as well as by string: a filled field's current
        // value is masked even after it was edited.
        const shown = session.tabs.size ? agentEntry(session) : undefined;
        return shown
          ? filler.scrubLive(sessionId, vaultDocumentKey(shown), vaultCdp(shown), result)
          : filler.scrub(sessionId, result);
      } finally {
        setAgentBrowserActivity(session, action, false, commandId, "finished");
        // The agent may have moved to another tab: a recording follows it.
        if (entries.get(session.viewId) === session) followAgentWhileRecording(session);
      }
    },
    dispose: () => {
      if (disposePromise) return disposePromise;
      disposePromise = (async () => {
        ipcDisposers.splice(0).forEach((dispose) => dispose());
        options.browserDownloadManager?.dispose();
        for (const viewId of [...entries.keys()]) {
          destroy(viewId);
        }
        if (options.browserHistoryStore)
          await options.browserHistoryStore.drain();
        while (pendingTemporaryPartitionClears.size > 0) {
          await Promise.all([...pendingTemporaryPartitionClears]);
        }
        await options.agentBrowserRuntime?.dispose();
      })();
      return disposePromise;
    },
    destroy,
    destroyAll: () => {
      for (const viewId of [...entries.keys()]) {
        destroy(viewId);
      }
    },
		startLiveStream,
		stopLiveStream,
		stopAllLiveStreams,
		handleRemoteInput,
		handleRemoteNavigation,
		handleRemoteTab,
		openLivePreview,
    getLastFocusedPanelContents: () => {
      if (lastFocusedViewId === null) return null;
      const session = entries.get(lastFocusedViewId);
      if (!session || !session.tabs.size) return null;
      const entry = activeEntry(session);
      // Stored narrowed as BrowserWebContents but is a full WebContents at runtime.
      const contents = entry.view.webContents as unknown as WebContents;
      return contents.isDestroyed() ? null : contents;
    },
    reloadAgentTab: (contents) => {
      const entry = tabsByWebContentsId.get(contents.id);
      if (entry?.agentTab === undefined) return false;
      entry.driver().nav("reload");
      return true;
    },
    toggleDevToolsForLastFocused: async () => {
      if (lastFocusedViewId === null) return null;
      const session = entries.get(lastFocusedViewId);
      if (!session) return null;
      return withBrowserOperation(session, () =>
        devtoolsAction(session, "toggle"),
      );
    },
    forgetLastFocusedPanel: () => {
      lastFocusedViewId = null;
      lastUsedViewId = null;
    },
    isRendererOwned,
    getProfileState,
    refreshProfileState,
    getProfileSwitchInfo,
    switchProfile,
    getProfileUsage,
    detachProfile,
    isProfileLive,
    clearProfileData,
    isLastUsedBrowser: () =>
      lastUsedViewId !== null && entries.has(lastUsedViewId),
    hasVisiblePanel: () =>
      [...entries.values()].some((session) => session.visible && session.tabs.size > 0 && !session.window),
    canAttachWindow,
    attachWindow,
    releaseWindow,
    recordingWindowSize: (viewId) => recordingWindowRequests.get(viewId),
    // Reordering the transparent shell above a live page can leave either
    // WebContentsView showing a stale compositor surface on macOS. A one-pixel
    // bounds nudge alone is insufficient: Electron also needs a visibility
    // reset. Hide immediately, then restore visibility together with the
    // bounds on the next tick. A same-turn setVisible(false)+setVisible(true)
    // can coalesce into a no-op (symptom: page stays blank until the overlay
    // closes), which is why the restore must not run synchronously.
    refreshLastFocusedPanelSurface: () => {
      const targetViewId = lastFocusedViewId ?? lastUsedViewId;
      // A page in its own window is not under the app window's shell.
      if (targetViewId !== null && !entries.get(targetViewId)?.window) refreshPanelSurface(targetViewId);
    },
  };

  function refreshPanelSurface(targetViewId: string): void {
    const session = entries.get(targetViewId);
    if (!session || !session.visible || !session.tabs.size) return;
    const entry = activeEntry(session);
    const bounds = session.bounds;
    if (bounds.width <= 0 || bounds.height <= 0) return;
    entry.view.setVisible?.(false);
    applyBrowserViewBounds(entry.view, {
      ...bounds,
      height: Math.max(1, bounds.height - 1),
    });
    setTimeout(() => {
      const current = entries.get(targetViewId);
      if (!current || !current.visible || !current.tabs.size) return;
      applyBrowserViewBounds(activeEntry(current).view, current.bounds, true);
    }, 0);
  }
}

function withDefaultScheme(raw: string): string {
  if (isWindowsAbsolutePath(raw) || isPosixAbsolutePath(raw))
    return localPathToFileURL(raw);
  if (/^https?:\/\//i.test(raw)) return raw;
  if (isLocalhostLike(raw)) return `http://${raw}`;
  // A single token with no whitespace can be a destination: an explicit scheme
  // (file:, mailto:, ...) or a bare hostname we default to https. Anything else —
  // whitespace-containing text, or a lone word that is not a hostname — is a
  // search query, not a URL (Chrome-style omnibox behavior).
  if (!/\s/.test(raw)) {
    if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(raw)) return raw;
    if (looksLikeHost(raw)) return `https://${raw}`;
  }
  return searchURL(raw);
}

// Treat input as a navigable host when the authority (the part before any
// path/query/fragment) is an IPv6 literal, carries an explicit :port, or has a
// dot (a domain). Bare words like "hi" fail this and become a search instead.
function looksLikeHost(raw: string): boolean {
  const host = raw.split(/[/?#]/, 1)[0];
  if (host === "") return false;
  if (host.startsWith("[") && host.includes("]")) return true;
  if (/:\d+$/.test(host)) return true;
  return host.includes(".");
}

function searchURL(query: string): string {
  return `https://www.google.com/search?q=${encodeURIComponent(query)}`;
}

function isWindowsAbsolutePath(raw: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(raw);
}

function isPosixAbsolutePath(raw: string): boolean {
  return raw.startsWith("/");
}

function localPathToFileURL(raw: string): string {
  if (isWindowsAbsolutePath(raw)) {
    const normalized = raw.replace(/\\/g, "/");
    return `file:///${encodePathSegments(normalized).replace(/^([A-Za-z])%3A(?=\/)/, "$1:")}`;
  }
  return `file://${encodePathSegments(raw)}`;
}

function encodePathSegments(pathname: string): string {
  return pathname.split("/").map(encodeURIComponent).join("/");
}

function isLocalhostLike(raw: string): boolean {
  return /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(
    raw,
  );
}

function emptyNavState(viewId: string): BrowserNavState {
  return {
    viewId,
    url: "",
    title: "",
    canGoBack: false,
    canGoForward: false,
    isLoading: false,
  };
}

function emptyTabsState(viewId: string): BrowserTabsState {
  return { viewId, activeTabId: "", tabs: [] };
}

function emptyDevToolsState(viewId: string): BrowserDevToolsState {
  return { viewId, open: false, activeTabId: "", placement: "undocked" };
}

function activeEntry(session: BrowserSessionEntry): BrowserEntry {
  const entry = session.tabs.get(session.activeTabId);
  if (!entry)
    throw browserError(
      "BROWSER_TARGET_UNAVAILABLE",
      "Active browser tab is unavailable",
    );
  return entry;
}

// Drawn in the Browser panel: the panel is visible with a real size and this
// is its tab in front. Every other tab is parked outside the window.
function isTabOnScreen(
  session: Pick<BrowserSessionEntry, "visible" | "activeTabId" | "bounds">,
  entry: Pick<BrowserEntry, "tabId">,
): boolean {
  return (
    session.visible &&
    session.activeTabId === entry.tabId &&
    session.bounds.width > 0 &&
    session.bounds.height > 0
  );
}

// The tab ID agent commands act on: the agent's own tab while it is open, else
// the tab in front (before the agent's first command binds one).
function agentTargetId(session: BrowserSessionEntry): string {
  const own = session.agentTargetTabId;
  return own && session.tabs.has(own) ? own : session.activeTabId;
}

function agentEntry(session: BrowserSessionEntry): BrowserEntry {
  const entry = session.tabs.get(agentTargetId(session));
  if (!entry)
    throw browserError(
      "BROWSER_TARGET_UNAVAILABLE",
      "Active browser tab is unavailable",
    );
  return entry;
}

// Binds the agent to the tab in front when it has no tab of its own yet, or
// its tab closed. A lost tab leaves a pending notice (agentRetargetPending) so
// a later result can tell the agent it now acts on a different page.
function bindAgentTarget(session: BrowserSessionEntry): void {
  const own = session.agentTargetTabId;
  if (own && session.tabs.has(own)) return;
  if (own !== undefined) session.agentRetargetPending = true;
  // A viewer tab (the agent browser's page, shown) is never the agent's own:
  // agent-browser cannot target it. The agent keeps following the person's
  // tab until it has a real one, so their next selection frees it.
  const front = session.tabs.get(session.activeTabId);
  session.agentTargetTabId = front && front.agentTab === undefined ? front.tabId : undefined;
}

function isBlankBrowserEntry(entry: BrowserEntry): boolean {
  const url = entry.view.webContents.getURL();
  return !url || url === "about:blank";
}

// agent-browser-runtime.ts's parseAgentBrowserJSON throws this exact code for
// any command the automation runtime's own process reports success:false for
// (e.g. its internal tab registry not recognizing a tabId session.tabs still
// has) — distinguishing it from an unrelated failure (the binary missing,
// the runtime already disposed, a malformed response) that a close-tab
// fallback should NOT quietly swallow.
function isAgentBrowserCommandFailure(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "AGENT_BROWSER_COMMAND_FAILED",
  );
}

function isAgentBrowserTimeout(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "AGENT_BROWSER_TIMEOUT",
  );
}

function isBrowserTargetMismatch(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "BROWSER_TARGET_MISMATCH",
  );
}

function isAgentBrowserWaitTimeout(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "AGENT_BROWSER_WAIT_TIMEOUT",
  );
}

// The `{ref[, text]}`-shaped action family "act" can resolve a target for and
// then perform, matching every case in the switch above that only ever needs a
// ref (or a ref plus text). "drag" (needs two independently-matched targets)
// and "select" (needs matching an option's text within a resolved control, not
// just the control) are harder matching problems and are deliberately excluded
// from v1.
const ACT_VERBS = new Set([
  "click",
  "dblclick",
  "focus",
  "hover",
  "fill",
  "type",
  "check",
  "uncheck",
]);

type ActionPostcondition = {
  kind: "url" | "text" | "dialog" | "navigation" | "dom-change";
  value?: string;
  timeoutMs: number;
};

type ActionNativeRunner = (
  action: string,
  args?: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<Record<string, unknown>>;

const ACTION_POSTCONDITION_POLL_INTERVAL_MS = 200;
const ACTION_OBSERVATION_DEADLINE = Symbol("action-observation-deadline");

function actionFacts(entry: BrowserEntry): Record<string, unknown> {
  return {
    tabId: entry.tabId,
    url: sanitizeBrowserURL(entry.view.webContents.getURL()),
    documentGeneration: entry.documentGeneration,
    navigationGeneration: entry.navigationGeneration,
  };
}

function actionPostcondition(
  args: Record<string, unknown>,
): ActionPostcondition | undefined {
  if (args.postcondition === undefined) return undefined;
  if (
    !args.postcondition ||
    typeof args.postcondition !== "object" ||
    Array.isArray(args.postcondition)
  ) {
    throw browserError("INVALID_ARGUMENT", "postcondition must be an object");
  }
  const raw = args.postcondition as Record<string, unknown>;
  const kind = raw.kind;
  if (
    !["url", "text", "dialog", "navigation", "dom-change"].includes(
      String(kind),
    )
  ) {
    throw browserError(
      "INVALID_ARGUMENT",
      "postcondition.kind must be url, text, dialog, navigation, or dom-change",
    );
  }
  const value = typeof raw.value === "string" ? raw.value : undefined;
  if ((kind === "url" || kind === "text") && !value) {
    throw browserError(
      "INVALID_ARGUMENT",
      `postcondition ${kind} requires value`,
    );
  }
  if (
    raw.timeoutMs !== undefined &&
    (typeof raw.timeoutMs !== "number" ||
      !Number.isInteger(raw.timeoutMs) ||
      raw.timeoutMs < 1 ||
      raw.timeoutMs > 55_000)
  ) {
    throw browserError(
      "INVALID_ARGUMENT",
      "postcondition.timeoutMs must be an integer between 1 and 55000",
    );
  }
  const requestedTimeout =
    typeof raw.timeoutMs === "number" ? raw.timeoutMs : 10_000;
  return {
    kind: kind as ActionPostcondition["kind"],
    ...(value !== undefined ? { value } : {}),
    timeoutMs: requestedTimeout,
  };
}

function waitForActionPoll(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, timeoutMs);
    function done() {
      signal?.removeEventListener("abort", aborted);
      resolve();
    }
    function aborted() {
      clearTimeout(timer);
      reject(
        browserError(
          "BROWSER_COMMAND_CANCELED",
          "Browser command was canceled",
        ),
      );
    }
    if (signal?.aborted) aborted();
    else signal?.addEventListener("abort", aborted, { once: true });
  });
}

async function actionPostconditionSatisfiedBeforeDispatch(
  postcondition: ActionPostcondition,
  entry: BrowserEntry,
  runNative: ActionNativeRunner,
): Promise<boolean> {
  if (postcondition.kind === "url") {
    return entry.view.webContents.getURL().includes(postcondition.value!);
  }
  if (postcondition.kind !== "text") return false;
  const result = await runNative("get", { property: "text" });
  const text =
    typeof result.text === "string"
      ? result.text
      : typeof result.value === "string"
        ? result.value
        : undefined;
  if (text === undefined) {
    throw browserError(
      "BROWSER_AUTOMATION_INVALID_OUTPUT",
      "Browser text output was invalid",
    );
  }
  return text.includes(postcondition.value!);
}

async function runActionObservationUntil(
  deadline: number,
  runNative: ActionNativeRunner,
  action: string,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Record<string, unknown> | typeof ACTION_OBSERVATION_DEADLINE> {
  throwIfAborted(signal);
  const remaining = deadline - Date.now();
  if (remaining <= 0) return ACTION_OBSERVATION_DEADLINE;

  const controller = new AbortController();
  let deadlineReached = false;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let rejectExternalAbort: ((error: unknown) => void) | undefined;
  const externalAbort = new Promise<never>((_resolve, reject) => {
    rejectExternalAbort = reject;
  });
  const onExternalAbort = () => {
    controller.abort();
    rejectExternalAbort?.(
      browserError("BROWSER_COMMAND_CANCELED", "Browser command was canceled"),
    );
  };
  signal?.addEventListener("abort", onExternalAbort, { once: true });
  // AbortSignal does not replay an abort that raced with listener
  // registration. Close that narrow gap before starting provider I/O.
  if (signal?.aborted) {
    signal.removeEventListener("abort", onExternalAbort);
    throw browserError(
      "BROWSER_COMMAND_CANCELED",
      "Browser command was canceled",
    );
  }

  const operation = runNative(action, args, controller.signal);
  const internalDeadline = new Promise<typeof ACTION_OBSERVATION_DEADLINE>(
    (resolve) => {
      timeout = setTimeout(() => {
        deadlineReached = true;
        controller.abort();
        resolve(ACTION_OBSERVATION_DEADLINE);
      }, remaining);
    },
  );

  try {
    return await Promise.race([operation, internalDeadline, externalAbort]);
  } catch (error) {
    if (signal?.aborted)
      throw browserError(
        "BROWSER_COMMAND_CANCELED",
        "Browser command was canceled",
      );
    if (deadlineReached) return ACTION_OBSERVATION_DEADLINE;
    throw error;
  } finally {
    if (timeout) clearTimeout(timeout);
    signal?.removeEventListener("abort", onExternalAbort);
    // A provider that ignores cancellation must not produce an unhandled
    // rejection after the bounded caller has already returned. The real native
    // runner kills its process on this signal; this catch is the defensive edge.
    void operation.catch(() => undefined);
  }
}

async function observeActionPostcondition(
  postcondition: ActionPostcondition,
  session: BrowserSessionEntry,
  sourceEntry: BrowserEntry,
  before: {
    documentGeneration: number;
    navigationGeneration: number;
    blockedNavigationGeneration: number;
  },
  beforeSnapshot: string,
  wasSatisfiedBeforeDispatch: boolean,
  actionResult: Record<string, unknown>,
  runNative: ActionNativeRunner,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + postcondition.timeoutMs;
  // A popup from the agent's tab moves the agent; the person switching tabs
  // in the panel does not count as this action navigating.
  const activeTabChanged = () =>
    agentEntry(session).tabId !== sourceEntry.tabId;
  const satisfiedNavigation = () =>
    activeTabChanged() ||
    sourceEntry.navigationGeneration > before.navigationGeneration;
  const cancelledNavigation = () =>
    !satisfiedNavigation() &&
    sourceEntry.blockedNavigationGeneration >
      before.blockedNavigationGeneration;
  const correlatedPageEffect = () =>
    satisfiedNavigation() ||
    sourceEntry.documentGeneration > before.documentGeneration;

  if (postcondition.kind === "url" || postcondition.kind === "text") {
    if (wasSatisfiedBeforeDispatch && !correlatedPageEffect()) {
      return {
        status: "already-satisfied",
        kind: postcondition.kind,
        expected: postcondition.value,
        reason: "pre-existing",
      };
    }
    try {
      const result = await runActionObservationUntil(
        deadline,
        runNative,
        "wait",
        {
          [postcondition.kind]: postcondition.value,
          timeoutMs: Math.max(1, deadline - Date.now()),
        },
        signal,
      );
      if (result === ACTION_OBSERVATION_DEADLINE) {
        return {
          status: cancelledNavigation() ? "cancelled" : "unmet",
          kind: postcondition.kind,
          expected: postcondition.value,
          reason: cancelledNavigation() ? "beforeunload" : "timeout",
        };
      }
      return {
        status: "satisfied",
        kind: postcondition.kind,
        expected: postcondition.value,
      };
    } catch (error) {
      throwIfAborted(signal);
      if (!isAgentBrowserWaitTimeout(error)) throw error;
      return {
        status: cancelledNavigation() ? "cancelled" : "unmet",
        kind: postcondition.kind,
        expected: postcondition.value,
        reason: cancelledNavigation() ? "beforeunload" : "timeout",
      };
    }
  }
  if (postcondition.kind === "dialog" && actionResult.dialogOpened === true) {
    return { status: "satisfied", kind: postcondition.kind };
  }

  for (;;) {
    throwIfAborted(signal);
    if (postcondition.kind === "navigation" && satisfiedNavigation()) {
      return { status: "satisfied", kind: postcondition.kind };
    }
    if (cancelledNavigation()) {
      return {
        status: "cancelled",
        kind: postcondition.kind,
        reason: "beforeunload",
      };
    }
    if (postcondition.kind === "dom-change") {
      if (sourceEntry.documentGeneration > before.documentGeneration) {
        return { status: "satisfied", kind: postcondition.kind };
      }
      // Compare like-for-like with act's interactive baseline. A full-page
      // snapshot would differ even when the DOM had not changed. Each process-
      // backed observation receives only the remaining postcondition budget.
      const snapshot = await runActionObservationUntil(
        deadline,
        runNative,
        "snapshot",
        { interactive: true },
        signal,
      );
      if (snapshot === ACTION_OBSERVATION_DEADLINE) {
        return { status: "unmet", kind: postcondition.kind, reason: "timeout" };
      }
      if (
        typeof snapshot.snapshot === "string" &&
        snapshot.snapshot !== beforeSnapshot
      ) {
        return { status: "satisfied", kind: postcondition.kind };
      }
    }
    if (postcondition.kind === "dialog") {
      const dialog = await runActionObservationUntil(
        deadline,
        runNative,
        "dialog",
        { operation: "status" },
        signal,
      );
      if (dialog === ACTION_OBSERVATION_DEADLINE) {
        return { status: "unmet", kind: postcondition.kind, reason: "timeout" };
      }
      if (
        dialog.open === true ||
        dialog.isOpen === true ||
        typeof dialog.type === "string"
      ) {
        return { status: "satisfied", kind: postcondition.kind, dialog };
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0)
      return { status: "unmet", kind: postcondition.kind, reason: "timeout" };
    await waitForActionPoll(
      signal,
      Math.min(ACTION_POSTCONDITION_POLL_INTERVAL_MS, remaining),
    );
  }
}

function isStaleReferenceError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "STALE_REFERENCE",
  );
}

function tabResult(
  entry: BrowserEntry,
  active: boolean,
): BrowserTabState & { untrustedExternalContent: true } {
  const { url, title } = entry.driver().page();
  return {
    id: entry.tabId,
    url,
    title,
    active,
    muted: entry.view.webContents.isAudioMuted(),
    ...(entry.audible ? { audible: true } : {}),
    ...(entry.favicon ? { favicon: entry.favicon } : {}),
    ...(entry.agentTab !== undefined ? { remote: { tabId: entry.agentTab } } : {}),
    untrustedExternalContent: true,
  };
}

// Renderer IPC deliberately keeps the real URL for the address bar and tab
// navigation. Agent/daemon responses use this separate projection because they
// are retained in tool output and transcripts.
function agentTabResult(
  entry: BrowserEntry,
  active: boolean,
): BrowserTabState & { untrustedExternalContent: true } {
  const tab = tabResult(entry, active);
  return {
    ...tab,
    url: sanitizeBrowserURL(tab.url),
    title: sanitizeBrowserTitle(tab.title),
  };
}

function agentTabsResult(
  session: BrowserSessionEntry,
): BrowserTabsState & { panelTabId: string; untrustedExternalContent: true } {
  // For the agent, the active tab is its own; panelTabId is the one the
  // person has in front.
  const agentTabId = agentTargetId(session);
  return {
    viewId: session.viewId,
    activeTabId: agentTabId,
    panelTabId: session.activeTabId,
    tabs: [...session.tabs.values()].map((entry) =>
      agentTabResult(entry, entry.tabId === agentTabId),
    ),
    untrustedExternalContent: true,
  };
}

function agentActionTarget(entry: BrowserEntry): {
  tabId: string;
  url: string;
  origin: string;
} {
  const rawURL = entry.view.webContents.getURL() || "about:blank";
  let origin = "";
  try {
    const parsed = new URL(rawURL);
    if (parsed.protocol === "http:" || parsed.protocol === "https:")
      origin = parsed.origin;
  } catch {
    // The sanitized URL still provides a bounded identity for transient or
    // malformed navigation state; origin is intentionally absent in that case.
  }
  return { tabId: entry.tabId, url: sanitizeBrowserURL(rawURL), origin };
}

type SnapshotDelta =
  | { kind: "full"; revision: number; text: string; refs: unknown }
  | { kind: "unchanged"; revision: number; baseRevision: number }
  | {
      kind: "delta";
      revision: number;
      baseRevision: number;
      changes: unknown[];
      treeChange: unknown;
    };

// Curved pointer movement needs painted frames: an offscreen panel would take
// the command to the request deadline instead of failing with something the
// agent can act on.
function assertPanelPainted(session: BrowserSessionEntry): void {
  if (!session.visible)
    throw browserError(
      "BROWSER_PANEL_HIDDEN",
      "Human pointer movement needs the Browser panel visible on screen. Ask the user to open it, or retry without --human.",
    );
  // The agent's tab behind the person's is parked offscreen: not painted.
  if (agentTargetId(session) !== session.activeTabId)
    throw browserError(
      "BROWSER_PANEL_HIDDEN",
      "Human pointer movement needs the agent's tab in front in the Browser panel. Ask the user to select it, or retry without --human.",
    );
}

// CDP input reaches a tab the person is not looking at, but that page reads
// document.hasFocus() as false, which some sites act on (rich-text editors,
// autocomplete that closes on blur, validation on blur). Best effort:
// agent-browser owns the debugger attachment, so a tab it has not attached
// yet is left alone.
async function emulateAgentFocus(entry: BrowserEntry): Promise<void> {
  const debug = entry.view.webContents.debugger;
  if (!debug?.isAttached()) return;
  try {
    await debug.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    entry.focusEmulated = true;
  } catch {
    // The page still works without it; only focus-sensitive sites differ.
  }
}

function parseSnapshotDelta(value: unknown): SnapshotDelta {
  const invalid = () =>
    browserError(
      "BROWSER_AUTOMATION_INVALID_OUTPUT",
      "Browser snapshot delta output was invalid",
    );
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw invalid();
  const snapshot = value as Record<string, unknown>;
  const { kind, revision, baseRevision } = snapshot;
  if (typeof revision !== "number" || !Number.isInteger(revision))
    throw invalid();
  if (kind === "full") {
    if (typeof snapshot.tree !== "string") throw invalid();
    return { kind, revision, text: snapshot.tree, refs: snapshot.refs };
  }
  if (typeof baseRevision !== "number" || !Number.isInteger(baseRevision))
    throw invalid();
  if (kind === "unchanged") return { kind, revision, baseRevision };
  if (kind === "delta" && Array.isArray(snapshot.changes)) {
    return {
      kind,
      revision,
      baseRevision,
      changes: snapshot.changes,
      treeChange: snapshot.treeChange,
    };
  }
  throw invalid();
}

function agentNavState(state: BrowserNavState): BrowserNavState {
  return {
    ...state,
    url: sanitizeBrowserURL(state.url),
    title: sanitizeBrowserTitle(state.title),
    ...(state.error ? { error: sanitizeURLsInText(state.error) } : {}),
  };
}

function agentURLResult(result: unknown): unknown {
  if (!result || typeof result !== "object" || !("url" in result))
    return result;
  return {
    ...result,
    url: sanitizeBrowserURL(String(result.url ?? "")),
  };
}

function listTabs(
  session: BrowserSessionEntry,
  change?: BrowserTabsState["change"],
): BrowserTabsState & { untrustedExternalContent: true } {
  const preview = previewTab(session);
  return {
    viewId: session.viewId,
    activeTabId: session.activeTabId,
    tabs: [...session.tabs.values()].map((entry) => {
      const tab = tabResult(entry, entry.tabId === session.activeTabId);
      return entry === preview ? { ...tab, preview: true } : tab;
    }),
    untrustedExternalContent: true,
    ...(change ? { change } : {}),
  };
}

function pushTabsState(
  options: BrowserViewHostOptions,
  session: BrowserSessionEntry,
  change?: BrowserTabsState["change"],
): BrowserTabsState {
  const state = listTabs(session, change);
  shellContents(options).send("browser:tabsState", state);
  return state;
}

function shellContents(options: BrowserViewHostOptions): WebContents {
  const contents = options.shellWebContents ?? options.mainWindow.webContents;
  if (!contents)
    throw new Error("Browser view host requires shell WebContents");
  return contents;
}

function hardenWebContents(
  contents: BrowserWebContents,
  options: BrowserViewHostOptions,
  entry: BrowserEntry,
  isCurrent: () => boolean,
  popupWebPreferences: Electron.WebPreferences,
  createPopup: (
    windowOptions: BrowserPopupOptions,
    details: Electron.HandlerDetails,
  ) => WebContents,
): void {
  contents.setWindowOpenHandler((details) => {
    const { url } = details;
    if (
      !isCurrent() ||
      (url !== "about:blank" && !isAllowedBrowserURL(url, options.rendererOrigin))
    ) {
      return { action: "deny" };
    }
    return {
      action: "allow",
      overrideBrowserWindowOptions: { webPreferences: popupWebPreferences },
      createWindow: (windowOptions) => createPopup(windowOptions, details),
    };
  });
  const blockUnsafeNavigation = (event: Electron.Event, url: string) => {
    if (!isAllowedBrowserURL(url, options.rendererOrigin)) {
      event.preventDefault();
      if (!isCurrent()) return;
      entry.state = { ...entry.state, error: "Unsupported browser URL" };
      shellContents(options).send("browser:navState", entry.state);
      return;
    }
    if (!isSameAnnotationPage(contents.getURL(), url)) {
      cancelAnnotation(options, entry, "navigation");
    }
  };
  contents.on("will-navigate", blockUnsafeNavigation);
  contents.on("will-redirect", blockUnsafeNavigation);
}

function wireNavEvents(
  contents: BrowserWebContents,
  options: BrowserViewHostOptions,
  entry: BrowserEntry,
  isActive: () => boolean,
  syncActiveBounds: () => void,
  syncTabs: () => void,
  recordHistory: (url: string, title: string, incrementVisit: boolean) => void,
  resetFind: () => void,
): void {
  const update = () => {
    syncTabs();
    if (isActive()) pushNavState(options, entry);
  };
  contents.on("did-navigate", (_event, url) => {
    resetFind();
    entry.documentGeneration += 1;
    entry.navigationGeneration += 1;
    clearStaleFavicon(entry, url);
    if (isActive()) syncActiveBounds();
    recordHistory(url, contents.getTitle(), true);
    update();
  });
  contents.on("did-navigate-in-page", (_event, url, isMainFrame) => {
    // Subframe hash/history changes are not application-level navigation for
    // either action postconditions or top-level browser history.
    if (isMainFrame === false) return;
    entry.navigationGeneration += 1;
    recordHistory(url, contents.getTitle(), true);
    update();
  });
  // Electron emits this when a beforeunload handler cancels a main-frame
  // navigation. Keep only a monotonic fact: action correlation snapshots the
  // value before dispatch, so an unrelated earlier guard cannot taint a later
  // command and we never change Chromium's default cancellation behavior.
  contents.on("will-prevent-unload", () => {
    entry.blockedNavigationGeneration += 1;
  });
  contents.on("page-title-updated", update);
  // A page starting or stopping sound re-renders the strip: the mute toggle
  // only shows on a tab that is audible or already muted. Audibility itself
  // is read from the webContents — the event only says it may have changed.
  contents.on("audio-state-changed", () => {
    const audible = contents.isCurrentlyAudible?.() === true;
    if (entry.audible === audible) return;
    entry.audible = audible;
    update();
  });
  contents.on("did-start-loading", () => {
    update();
  });
  contents.on("did-stop-loading", () => {
    const annotationSession = annotationSessionFor(entry);
    contents.send("browser:annotation:setMode", {
      enabled: entry.annotationEnabled,
      ...(annotationSession ? { session: annotationSession } : {}),
      ...(entry.annotationTheme ? { theme: entry.annotationTheme } : {}),
    });
    if (entry.annotationEnabled) contents.focus();
    pushAnnotationState(options, entry, annotationSession);
    recordHistory(contents.getURL(), contents.getTitle(), false);
    update();
  });
  contents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      if (errorCode === -3) return;
      // A page can contain third-party images, frames, or scripts that fail
      // independently. Only a main-frame failure means the browser page itself
      // should be replaced with AO's error state.
      if (isMainFrame === false) return;
      cancelAnnotation(options, entry, "navigation");
      if (isActive()) entry.view.setVisible?.(false);
      entry.state = {
        ...readNavState(entry),
        error: String(errorDescription || "Unable to load page"),
      };
      if (isActive())
        shellContents(options).send("browser:navState", entry.state);
    },
  );
}

// A same-tab navigation to a different site (search result, link, address bar)
// keeps the previous site's favicon displayed until the new one has been
// fetched and decoded — a real network round trip — which reads as a laggy
// icon swap. Clear it as soon as the new origin is known (favicons are
// near-always origin-scoped, so a same-origin navigation likely keeps the
// same one and is left alone) so the rail falls back to the generic icon
// immediately instead of showing the *wrong* one while it waits. Called from
// wireNavEvents' own did-navigate handler rather than registering a second
// listener for the same event.
function clearStaleFavicon(entry: BrowserEntry, url: string): void {
  // An agent tab's icon is its agent page's, which the viewer's own loads
  // (a reload, a move to a new origin) do not change.
  if (entry.agentTab !== undefined) return;
  const origin = originOf(url);
  if (origin && origin === entry.faviconOrigin) return;
  entry.favicon = undefined;
  entry.faviconSourceUrl = undefined;
  entry.faviconPendingUrl = undefined;
  entry.faviconOrigin = undefined;
}

function wireFaviconEvents(
  contents: BrowserWebContents,
  entry: BrowserEntry,
  syncTabs: () => void,
): void {
  contents.on("page-favicon-updated", (_event, favicons) => {
    // An agent tab shows its agent page's icon, from its viewer's reports;
    // the viewer page's own icon is never fetched.
    if (entry.agentTab !== undefined) return;
    const url = favicons[0];
    // Not yet applied (faviconSourceUrl) and not already in flight
    // (faviconPendingUrl) — a page re-announcing the same favicon while a
    // prior fetch for it is still pending must not start a duplicate.
    if (
      !url ||
      url === entry.faviconSourceUrl ||
      url === entry.faviconPendingUrl
    )
      return;
    entry.faviconPendingUrl = url;
    void fetchFavicon(entry, url).then((dataUrl) => {
      if (entry.faviconPendingUrl === url) entry.faviconPendingUrl = undefined;
      // Leave faviconSourceUrl unset on failure (rather than marking the
      // URL "seen") so a later page-favicon-updated event for the same
      // URL — browsers re-fire these on soft/in-page navigations — gets a
      // fresh attempt instead of being permanently stuck on the fallback
      // icon from one transient fetch failure.
      if (entry.faviconSourceUrl !== url && dataUrl) {
        entry.faviconSourceUrl = url;
        entry.favicon = dataUrl;
        entry.faviconOrigin = originOf(url);
        syncTabs();
      }
    });
  });
}

function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

// Fetched through the tab's own isolated partition (not the shell session), so
// it carries whatever cookies/proxy config that site's tab already has, and
// resized/re-encoded like other browser-view thumbnail capture in this file.
async function fetchFavicon(
  entry: BrowserEntry,
  url: string,
): Promise<string | undefined> {
  const tabSession = (entry.view.webContents as unknown as WebContents).session;
  return fetchFaviconFromSession(tabSession, url);
}

async function fetchFaviconFromSession(
  tabSession: Session,
  url: string,
): Promise<string | undefined> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    FAVICON_REQUEST_TIMEOUT_MS,
  );
  try {
    // Some sites inline a tiny favicon as a data: URI rather than serving a
    // file — decode it directly instead of rejecting it as an unsupported
    // scheme, still normalized/capped through the same resize path.
    if (url.startsWith("data:")) {
      const image = nativeImage.createFromDataURL(url);
      if (image.isEmpty()) return undefined;
      return image
        .resize({ width: FAVICON_SIZE, height: FAVICON_SIZE, quality: "good" })
        .toDataURL();
    }
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:")
      return undefined;
    const response = await tabSession.fetch(url, { signal: controller.signal });
    if (!response.ok) return undefined;
    const buffer = await readBoundedResponseBody(response, MAX_FAVICON_BYTES);
    if (!buffer || buffer.byteLength === 0) return undefined;
    try {
      const image = nativeImage.createFromBuffer(buffer);
      if (!image.isEmpty()) {
        return image
          .resize({
            width: FAVICON_SIZE,
            height: FAVICON_SIZE,
            quality: "good",
          })
          .toDataURL();
      }
    } catch {
      // Fall through to the validated ICO path below. Test environments and
      // some Electron platforms throw rather than returning an empty image.
    }
    // nativeImage does not decode ICO buffers on every platform (notably
    // macOS), while Chromium's <img> decoder does. Preserve a bounded,
    // structurally valid ICO as local image data rather than falling back to
    // a direct renderer request that would escape the selected profile.
    if (isIcoBuffer(buffer))
      return `data:image/x-icon;base64,${buffer.toString("base64")}`;
    return undefined;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

function isIcoBuffer(buffer: Buffer): boolean {
  return (
    buffer.byteLength >= 6 &&
    buffer.readUInt16LE(0) === 0 &&
    buffer.readUInt16LE(2) === 1 &&
    buffer.readUInt16LE(4) > 0
  );
}

async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
): Promise<Buffer | undefined> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    return undefined;
  }
  const reader = response.body?.getReader();
  if (!reader) return undefined;
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(
    chunks.map((chunk) => Buffer.from(chunk)),
    total,
  );
}

function cancelAnnotation(
  options: BrowserViewHostOptions,
  entry: BrowserEntry,
  reason: BrowserAnnotationCancelPayload["reason"],
): void {
  if (!entry.annotationEnabled) return;
  entry.annotationEnabled = false;
  entry.view.webContents.send("browser:annotation:setMode", { enabled: false });
  shellContents(options).send("browser:annotation:canceled", {
    viewId: entry.state.viewId,
    reason,
  });
}

function annotationPageKey(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return url.split("#")[0] ?? url;
  }
}

function annotationSessionFor(
  entry: BrowserEntry,
): BrowserAnnotationSession | undefined {
  return entry.annotationSessions.get(
    annotationPageKey(entry.view.webContents.getURL()),
  )?.session;
}

function storeAnnotationSession(
  entry: BrowserEntry,
  session: BrowserAnnotationSession,
): { pageKey: string; token: string } {
  const pageKey = annotationPageKey(session.page.url);
  const token = randomUUID();
  entry.annotationSessions.set(pageKey, { session, token });
  return { pageKey, token };
}

function pushAnnotationState(
  options: BrowserViewHostOptions,
  entry: BrowserEntry,
  annotationSession = annotationSessionFor(entry),
): void {
  const payload: BrowserAnnotationStatePayload = {
    viewId: entry.state.viewId,
    count: annotationSession?.annotations.length ?? 0,
    screenshotCount: annotationSession?.screenshots.length ?? 0,
    hasDraft: Boolean(annotationSession?.draft),
  };
  shellContents(options).send("browser:annotation:state", payload);
}

function isSameAnnotationPage(source: string, destination: string): boolean {
  try {
    const sourceURL = new URL(source);
    const destinationURL = new URL(destination);
    sourceURL.hash = "";
    destinationURL.hash = "";
    return sourceURL.href === destinationURL.href;
  } catch {
    return source === destination;
  }
}

function pushNavState(
  options: BrowserViewHostOptions,
  entry: BrowserEntry,
): BrowserNavState {
  entry.state = readNavState(entry);
  shellContents(options).send("browser:navState", entry.state);
  return entry.state;
}

// Drives the agent browser page an agent tab shows, through its viewer.
function runInRemoteViewer(entry: BrowserEntry, call: string): Promise<unknown> {
  return entry.view.webContents
    .executeJavaScript(`window.__rbHost && window.__rbHost.${call}`)
    .catch(() => undefined);
}

// Whether an agent tab's viewer page runs. One that failed to load (Chromium's
// error page, or the proxy's 404 while its host was away) keeps the viewer's
// address but has no script: nothing drives the agent's page through it, and
// no socket comes back by itself.
function viewerRuns(entry: BrowserEntry): Promise<boolean> {
  return entry.view.webContents
    .executeJavaScript("typeof window.__rbHost === 'object'")
    .then((runs) => runs === true, () => false);
}

function isHardReloadShortcut(input: BrowserShortcutInput, isMac: boolean): boolean {
  const primary = isMac ? input.meta && !input.control : input.control && !input.meta;
  return primary && input.shift && !input.alt && input.key.toLowerCase() === "r";
}

function readNavState(entry: BrowserEntry): BrowserNavState {
  const page = entry.driver().page();
  return {
    viewId: entry.state.viewId,
    ...page,
    // about:blank is the cleared/blank state — surface it as an empty url so
    // the panel renders its "enter a URL" empty state and the address bar is
    // blank rather than showing "about:blank".
    url: page.url === "about:blank" ? "" : page.url,
    // Only while the tab is still on the refusing site.
    ...(entry.siteBlock && hostOf(page.url) === entry.siteBlock.host ? { siteBlock: entry.siteBlock } : {}),
  };
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function wireAutomationEvents(
  contents: BrowserWebContents,
  entry: BrowserEntry,
): void {
  contents.debugger?.on("message", (_event, method, params) => {
    handleNetworkDebuggerEvent(
      entry,
      method,
      params as Record<string, unknown>,
    );
  });
}

/** The vault's identity for the document a tab shows: `<tab>:<document>`. */
function vaultDocumentKey(entry: BrowserEntry): string {
  return `${entry.tabId}:${entry.documentGeneration}`;
}

/** CDP for the vault's in-page checks on this tab. */
function vaultCdp(entry: BrowserEntry): { sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> } {
  return {
    sendCommand: async (method, params) => {
      await ensureDebugger(entry);
      return entry.view.webContents.debugger.sendCommand(method, params);
    },
  };
}

async function ensureDebugger(entry: BrowserEntry): Promise<void> {
  await entry.ready;
  const debug = entry.view.webContents.debugger;
  if (!debug)
    throw browserError(
      "BROWSER_TARGET_UNAVAILABLE",
      "Browser debugger is unavailable",
    );
  if (!debug.isAttached()) {
    try {
      debug.attach("1.3");
    } catch (error) {
      throw browserError(
        "BROWSER_TARGET_UNAVAILABLE",
        error instanceof Error
          ? error.message
          : "Unable to attach to browser target",
      );
    }
  }
  // No Runtime.enable: none of these callers needs it, and an enabled Runtime
  // is visible to pages and scored as automation by bot managers.
  await debug.sendCommand("DOM.enable");
}

function networkEntryFor(session: BrowserSessionEntry): BrowserEntry {
  if (session.networkTabId) {
    const captured = session.tabs.get(session.networkTabId);
    if (captured) return captured;
    session.networkTabId = undefined;
  }
  return agentEntry(session);
}

async function startNetworkCapture(
  session: BrowserSessionEntry,
  entry: BrowserEntry,
  durationSeconds: number,
  // Expiry ends capture outside any command, so whoever tracks its state
  // (background throttling) must hear about it.
  onExpired?: () => void,
): Promise<unknown> {
  const existing = networkEntryFor(session);
  if (existing.networkCapture?.active) {
    return { ...networkCaptureStatus(existing), alreadyActive: true };
  }
  if (existing !== entry) disposeNetworkCapture(existing, "restarted");
  disposeNetworkCapture(entry, "restarted");
  await ensureDebugger(entry);
  await entry.view.webContents.debugger.sendCommand("Network.enable");
  const started = Date.now();
  const capture: BrowserNetworkCapture = {
    active: true,
    tabId: entry.tabId,
    startedAt: new Date(started).toISOString(),
    expiresAt: new Date(started + durationSeconds * 1_000).toISOString(),
    maxEntries: MAX_NETWORK_REQUESTS,
    nextSequence: 1,
    requests: [],
    byRequestId: new Map(),
  };
  capture.timer = setTimeout(() => {
    void stopNetworkCapture(entry, "expired").finally(() => onExpired?.());
  }, durationSeconds * 1_000);
  entry.networkCapture = capture;
  session.networkTabId = entry.tabId;
  return networkCaptureStatus(entry);
}

function networkCaptureStatus(entry: BrowserEntry): Record<string, unknown> {
  const capture = entry.networkCapture;
  if (!capture) {
    return {
      active: false,
      metadataOnly: true,
      tabId: entry.tabId,
      requestCount: 0,
      maxEntries: MAX_NETWORK_REQUESTS,
      untrustedExternalContent: true,
    };
  }
  return {
    active: capture.active,
    metadataOnly: true,
    tabId: capture.tabId,
    requestCount: capture.requests.length,
    maxEntries: capture.maxEntries,
    startedAt: capture.startedAt,
    expiresAt: capture.expiresAt,
    ...(capture.stoppedAt ? { stoppedAt: capture.stoppedAt } : {}),
    ...(capture.stopReason ? { stopReason: capture.stopReason } : {}),
    untrustedExternalContent: true,
  };
}

function networkCaptureResult(entry: BrowserEntry): Record<string, unknown> {
  return {
    ...networkCaptureStatus(entry),
    requests: (entry.networkCapture?.requests ?? []).map(publicNetworkRequest),
    untrustedExternalContent: true,
  };
}

async function stopNetworkCapture(
  entry: BrowserEntry,
  reason: string,
): Promise<Record<string, unknown>> {
  const capture = entry.networkCapture;
  if (!capture?.active) return networkCaptureResult(entry);
  if (capture.timer) {
    clearTimeout(capture.timer);
    capture.timer = undefined;
  }
  capture.active = false;
  capture.stoppedAt = new Date().toISOString();
  capture.stopReason = reason;
  // The debugger attachment is shared by capture, agent-browser, and DevTools.
  // Stop recording locally, but leave the shared Network domain enabled until
  // the attachment itself is released.
  return networkCaptureResult(entry);
}

function clearNetworkCapture(entry: BrowserEntry): Record<string, unknown> {
  const capture = entry.networkCapture;
  if (capture) {
    capture.requests = [];
    capture.byRequestId.clear();
  }
  return networkCaptureStatus(entry);
}

function disposeNetworkCapture(entry: BrowserEntry, reason: string): void {
  const capture = entry.networkCapture;
  if (!capture) return;
  if (capture.timer) clearTimeout(capture.timer);
  capture.timer = undefined;
  capture.active = false;
  capture.stoppedAt = new Date().toISOString();
  capture.stopReason = reason;
}

function handleNetworkDebuggerEvent(
  entry: BrowserEntry,
  method: string,
  params: Record<string, unknown>,
): void {
  const capture = entry.networkCapture;
  if (!capture?.active || !method.startsWith("Network.")) return;

  const requestID =
    typeof params.requestId === "string" ? params.requestId : "";
  if (!requestID) return;
  const timestamp = finiteNumber(params.timestamp);

  if (method === "Network.requestWillBeSent") {
    const request = objectValue(params.request);
    const url = typeof request.url === "string" ? request.url : "";
    const previous = capture.byRequestId.get(requestID);
    const redirect = objectValue(params.redirectResponse);
    if (previous && Object.keys(redirect).length > 0) {
      applyNetworkResponse(previous, redirect);
      finishNetworkRequest(previous, timestamp);
      previous.redirectedTo = sanitizeBrowserURL(url);
    }
    const wallTime = finiteNumber(params.wallTime);
    const item: InternalBrowserNetworkRequest = {
      id: `n${capture.nextSequence++}`,
      protocolRequestId: requestID,
      method: typeof request.method === "string" ? request.method : "GET",
      url: sanitizeBrowserURL(url),
      resourceType:
        typeof params.type === "string" ? params.type.toLowerCase() : undefined,
      startedAt: wallTime
        ? new Date(wallTime * 1_000).toISOString()
        : new Date().toISOString(),
      startedMonotonic: timestamp,
      requestHeaders: selectedNetworkHeaders(request.headers, "request"),
    };
    appendNetworkRequest(capture, item);
    capture.byRequestId.set(requestID, item);
    return;
  }

  const item = capture.byRequestId.get(requestID);
  if (!item) return;
  switch (method) {
    case "Network.responseReceived":
      applyNetworkResponse(item, objectValue(params.response));
      break;
    case "Network.loadingFinished":
      finishNetworkRequest(item, timestamp);
      break;
    case "Network.loadingFailed":
      item.failed = true;
      item.canceled = params.canceled === true;
      item.errorText =
        typeof params.errorText === "string"
          ? params.errorText
          : "Request failed";
      finishNetworkRequest(item, timestamp);
      break;
    case "Network.requestServedFromCache":
      item.fromCache = true;
      break;
  }
}

function applyNetworkResponse(
  item: InternalBrowserNetworkRequest,
  response: Record<string, unknown>,
): void {
  const status = finiteNumber(response.status);
  if (status !== undefined) item.status = status;
  if (typeof response.statusText === "string" && response.statusText)
    item.statusText = response.statusText;
  if (typeof response.mimeType === "string" && response.mimeType)
    item.mimeType = response.mimeType;
  item.fromCache =
    item.fromCache === true ||
    response.fromDiskCache === true ||
    response.fromPrefetchCache === true;
  item.fromServiceWorker = response.fromServiceWorker === true;
  item.responseHeaders = selectedNetworkHeaders(response.headers, "response");
}

function finishNetworkRequest(
  item: InternalBrowserNetworkRequest,
  timestamp: number | undefined,
): void {
  if (timestamp !== undefined && item.startedMonotonic !== undefined) {
    item.durationMs = Math.max(
      0,
      Math.round((timestamp - item.startedMonotonic) * 1_000),
    );
  }
}

function appendNetworkRequest(
  capture: BrowserNetworkCapture,
  item: InternalBrowserNetworkRequest,
): void {
  capture.requests.push(item);
  if (capture.requests.length <= capture.maxEntries) return;
  const removed = capture.requests.shift();
  if (
    removed &&
    capture.byRequestId.get(removed.protocolRequestId) === removed
  ) {
    capture.byRequestId.delete(removed.protocolRequestId);
  }
}

function publicNetworkRequest(
  item: InternalBrowserNetworkRequest,
): BrowserNetworkRequest {
  const {
    protocolRequestId: _protocolRequestId,
    startedMonotonic: _startedMonotonic,
    ...result
  } = item;
  return result;
}

const SAFE_REQUEST_HEADERS = new Set([
  "accept",
  "content-type",
  "origin",
  "referer",
  "sec-fetch-mode",
  "sec-fetch-site",
]);
const SAFE_RESPONSE_HEADERS = new Set([
  "access-control-allow-headers",
  "access-control-allow-methods",
  "access-control-allow-origin",
  "cache-control",
  "content-length",
  "content-type",
  "location",
  "vary",
]);

function selectedNetworkHeaders(
  value: unknown,
  kind: "request" | "response",
): Record<string, string> | undefined {
  const headers = objectValue(value);
  const allowed =
    kind === "request" ? SAFE_REQUEST_HEADERS : SAFE_RESPONSE_HEADERS;
  const selected: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = rawName.toLowerCase();
    if (!allowed.has(name)) continue;
    let headerValue =
      typeof rawValue === "string" ? rawValue : String(rawValue);
    if (name === "referer" || name === "location")
      headerValue = sanitizeBrowserURL(headerValue);
    selected[name] = headerValue.slice(0, 1_000);
  }
  return Object.keys(selected).length > 0 ? selected : undefined;
}

function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

async function unhighlightEntry(entry: BrowserEntry): Promise<unknown> {
  await ensureDebugger(entry);
  await entry.view.webContents.debugger.sendCommand("Overlay.enable");
  await entry.view.webContents.debugger.sendCommand("Overlay.hideHighlight");
  return { url: entry.view.webContents.getURL() };
}

function stringArg(
  args: Record<string, unknown>,
  name: string,
  code: string,
  message: string,
  allowEmpty = false,
): string {
  const value = args[name];
  if (typeof value !== "string" || (!allowEmpty && !value.trim()))
    throw browserError(code, message);
  return value;
}

function numberArg(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(min, Math.min(max, Math.round(value)));
}

function networkDurationArg(value: unknown): number {
  if (value === undefined) return DEFAULT_NETWORK_CAPTURE_SECONDS;
  if (
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_NETWORK_CAPTURE_SECONDS
  ) {
    throw browserError(
      "INVALID_ARGUMENT",
      `network capture duration must be an integer from 1 to ${MAX_NETWORK_CAPTURE_SECONDS} seconds`,
    );
  }
  return value;
}

function normalizeAgentBrowserURL(input: string): string {
  const raw = input.trim();
  if (!raw) throw browserError("URL_REQUIRED", "url is required");
  if (
    isWindowsAbsolutePath(raw) ||
    isPosixAbsolutePath(raw) ||
    /^file:/i.test(raw)
  ) {
    throw browserError(
      "BROWSER_URL_FORBIDDEN",
      "Agent browser commands cannot open local files",
    );
  }
  if (
    !/^https?:\/\//i.test(raw) &&
    !isLocalhostLike(raw) &&
    !looksLikeHost(raw)
  ) {
    throw browserError(
      "INVALID_URL",
      "ao browser open requires an explicit http(s) URL or hostname",
    );
  }
  const normalized = normalizeBrowserURL(raw);
  if (normalized.protocol !== "http:" && normalized.protocol !== "https:") {
    throw browserError(
      "BROWSER_URL_FORBIDDEN",
      "Agent browser commands support only http(s) URLs",
    );
  }
  return normalized.href;
}

function externalText(
  value: unknown,
  maxBytes = MAX_EXTERNAL_TEXT_BYTES,
): string {
  const raw = value == null ? "" : String(value);
  const bytes = Buffer.from(raw, "utf8");
  if (bytes.length <= maxBytes) return raw;
  return `${bytes.subarray(0, maxBytes).toString("utf8")}\n[Content truncated at ${maxBytes} bytes]`;
}

function markUntrusted(value: string): string {
  const escaped = value
    .replaceAll(UNTRUSTED_BEGIN, `\\u003c${UNTRUSTED_BEGIN.slice(1)}`)
    .replaceAll(UNTRUSTED_END, `\\u003c${UNTRUSTED_END.slice(1)}`);
  return `${UNTRUSTED_BEGIN}\n${escaped}\n${UNTRUSTED_END}`;
}

function browserSignalMessages(
  session: BrowserSessionEntry,
): BrowserLogEntry[] {
  return session.signals.entries.map((entry) => ({
    level: "error",
    message: markUntrusted(externalText(entry.message)),
    source:
      entry.kind === "console-error"
        ? "browser-console"
        : entry.kind === "site-blocked"
          ? "browser-site"
          : "browser-network",
    timestamp: entry.timestamp,
  }));
}

function normalizeNativeMessages(
  result: Record<string, unknown>,
  action: string,
): {
  messages: BrowserLogEntry[];
  target: unknown;
  untrustedExternalContent: true;
} {
  const raw = Array.isArray(result.messages)
    ? result.messages
    : Array.isArray(result.value)
      ? result.value
      : [];
  const messages = raw.map((item): BrowserLogEntry => {
    if (typeof item === "string") {
      return {
        level: action === "errors" ? "error" : "log",
        message: markUntrusted(externalText(sanitizeURLsInText(item))),
        timestamp: new Date().toISOString(),
      };
    }
    const record =
      item && typeof item === "object" ? (item as Record<string, unknown>) : {};
    const level =
      typeof record.level === "string"
        ? record.level
        : typeof record.type === "string"
          ? record.type
          : action === "errors"
            ? "error"
            : "log";
    const message =
      typeof record.message === "string"
        ? record.message
        : typeof record.text === "string"
          ? record.text
          : JSON.stringify(record);
    return {
      level,
      message: markUntrusted(externalText(sanitizeURLsInText(message))),
      timestamp:
        typeof record.timestamp === "string"
          ? record.timestamp
          : new Date().toISOString(),
    };
  });
  return { messages, target: result.target, untrustedExternalContent: true };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw browserError(
      "BROWSER_COMMAND_CANCELED",
      "Browser command was canceled",
    );
}

function abortableBrowserResult<T>(
  work: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) return work;
  if (signal.aborted)
    return Promise.reject(
      browserError("BROWSER_COMMAND_CANCELED", "Browser command was canceled"),
    );
  return new Promise<T>((resolve, reject) => {
    const abort = () =>
      reject(
        browserError(
          "BROWSER_COMMAND_CANCELED",
          "Browser command was canceled",
        ),
      );
    signal.addEventListener("abort", abort, { once: true });
    work
      .then(resolve, reject)
      .finally(() => signal.removeEventListener("abort", abort));
  });
}

function browserError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export { sanitizeBrowserTitle, sanitizeBrowserURL };
