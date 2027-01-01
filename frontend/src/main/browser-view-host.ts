import { randomUUID } from "node:crypto";
import {
  browserPageURL,
  sanitizeBrowserTitle,
  sanitizeBrowserURL,
  sanitizeURLsInText,
} from "../shared/browser-sanitize";
import type {
  IpcMainEvent,
  IpcMainInvokeEvent,
  NativeImage,
  Session,
  WebContents,
} from "electron";
import type {
  BrowserAnnotationActionInput,
  BrowserAnnotationCancelPayload,
  BrowserAnnotationCompleteInput,
  BrowserAnnotationDiscardInput,
  BrowserAnnotationModeInput,
  BrowserAnnotationPageCancelPayload,
  BrowserAnnotationPageSubmitPayload,
  BrowserAnnotationSession,
  BrowserAnnotationSnapshot,
  BrowserAnnotationSubmitPayload,
} from "../shared/browser-annotations";
import { createBrowserAnnotationSession } from "../shared/browser-annotations";
import {
  isValidBrowserProfileSessionId,
  normalizeBrowserProfileId,
  type BrowserProfileId,
  type BrowserProfileUsage,
  type BrowserProfileViewState,
} from "../shared/browser-profiles";
import { attachAppShortcuts } from "./app-shortcuts";
import { ExpectedIpcError } from "./main-error-capture";
import {
  agentCommandStarted,
  navigationCommitted,
  navigationFailed,
  navigationStarted,
  newNavigationUsage,
  personIntent,
  remotePageMoved,
  type NavigationUsageKind,
} from "./browser-host/navigation-usage";
import { agentCommandOnTab, liveAgentTargetTab } from "./browser-host/utils";
import { APP_SHORTCUT_PRESSED_CHANNEL } from "../shared/shortcuts";
import type {
  AgentBrowserTarget,
  AgentBrowserTargetProvider,
} from "./agent-browser-cdp-bridge";
import { trustPreviewCertificate } from "./preview-certificate";
import { REMOTE_TAB_REPORT, parseRemoteTabReport } from "../shared/remote-tab";
import { BrowserScreencast } from "./browser-screencast";
import { type BrowserSiteBlock, classifySiteResponse } from "../shared/browser-site-block";
import type {
  BrowserLiveSink,
  BrowserLiveState,
  BrowserRemoteInput,
  BrowserRemoteNavigation,
  BrowserRemoteTabAction,
} from "./browser-live-types";

import {
  AGENT_KEEPALIVE_SCREENCAST,
  ANNOTATION_SNAPSHOT_MAX_DIMENSION,
  ANNOTATION_SNAPSHOT_TIMEOUT_MS,
  BROWSER_NO_DRAG_CSS,
  BROWSER_VIEW_BORDER_RADIUS,
  DEFAULT_AGENT_IDLE_RELEASE_MS,
  PERSON_CONTROL_WAIT_MS,
  DEFAULT_ENTRY_READY_TIMEOUT_MS,
  isLinkInput,
  LINK_INPUT_WINDOW_MS,
  DEFAULT_NATIVE_DEVTOOLS_PLACEMENT,
  MAX_BROWSER_SIGNAL_BYTES,
  MAX_BROWSER_SIGNALS,
  OFFSCREEN_BOUNDS,
  POPUP_TARGET_SYNC_TIMEOUT_MS,
  PROFILE_SWITCH_SETTLE_MS,
  SCREENSHOT_FALLBACK_TIMEOUT_MS,
  SITE_CHALLENGE_GRACE_MS,
  SITE_CHALLENGE_LOOP_MS,
  browserScrollbarCSS,
  type BrowserAgentActivityState,
  type BrowserAgentTurn,
  type BrowserBoundsInput,
  type BrowserDevToolsInput,
  type BrowserDevToolsPlacement,
  type BrowserDevToolsState,
  type BrowserElectronSession,
  type BrowserEntry,
  type BrowserFindInput,
  type BrowserFindState,
  type BrowserFindStopInput,
  type BrowserNavState,
  type BrowserNavigateInput,
  type BrowserRect,
  type BrowserRuntimeState,
  type BrowserSessionEntry,
  type BrowserShortcutAction,
  type BrowserSignalEntry,
  type BrowserTabState,
  type BrowserTabsState,
  type BrowserViewHost,
  type BrowserViewHostOptions,
  type BrowserViewLike,
  type BrowserWebContents,
  type InternalBrowserDevToolsOperation,
  type TabDriver,
  type TabNavCommand,
} from "./browser-host/types";
import {
  abortableBrowserResult,
  activeEntry,
  agentTargetId,
  browserError,
  browserShortcutAction,
  canWriteBrowserClipboard,
  clampBoundsToWindow,
  emptyNavState,
  externalText,
  isAgentBrowserCommandFailure,
  isAllowedBrowserURL,
  isBlankBrowserEntry,
  isBrowserTargetMismatch,
  isHardReloadShortcut,
  isTabOnScreen,
  isTemporaryBrowserPartition,
  listTabs,
  normalizeAgentBrowserURL,
  normalizeBrowserURL,
  previewTab,
  pushNavState,
  pushTabsState,
  readNavState,
  remoteBrowserSessionId,
  remoteHostOfBrowserSession,
  scaleBoundsForZoom,
  sessionBrowserPartition,
  shellContents,
  shouldHandleAppShortcutInBrowserContext,
  stringArg,
  tabResult,
  throwIfAborted,
} from "./browser-host/utils";
import {
  annotationPageKey,
  annotationSessionFor,
  sendAnnotationMode,
  cancelAnnotation,
  isSameAnnotationPage,
  isValidAnnotationSession,
  pushAnnotationState,
  setTabAnnotating,
  storeAnnotationSession,
} from "./browser-host/annotations";
import { wireFaviconEvents } from "./browser-host/favicons";
import {
  clearNetworkCapture,
  disposeNetworkCapture,
  ensureDebugger,
} from "./browser-host/network-capture";
import { createAgentCommandExecutor } from "./browser-host/agent-commands";
import { gateAgentCommands } from "./browser-host/agent-gate";
import { createBrowserControl } from "./browser-host/browser-control";
import { createReplSessionManager } from "./browser-host/repl-sessions";
import { wireJavaScriptDialogs } from "./browser-host/js-dialogs";
import { createElementPicker } from "./browser-host/element-picker";
import { watchPersonInput } from "./browser-host/person-input";
import {
  DESKTOP_FIT_MIN_PANEL_WIDTH,
  initAgentTabZoom,
  markUserZoomOverride,
  reconcileTabZoom,
  setTabExplicitViewport,
} from "./browser-host/tab-zoom";
import { registerBrowserIpcHandlers } from "./browser-host/ipc-handlers";
import {
  hardenWebContents,
  loadEntryReady,
  runInRemoteViewer,
  viewerRuns,
  wireAutomationEvents,
  wireNavEvents,
} from "./browser-host/webcontents-wiring";

const SHELL_COVER_WAIT_MS = 5_000;
const TWO_FRAMES = "new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(() => done())))";
const PROFILE_SWITCH_HOLD_MS = 3_000;
const PAGE_DRAW_WAIT_MS = 500;
/** How long `browser_run`'s openTab waits for a page to arrive. */
const AGENT_PAGE_ARRIVAL_TIMEOUT_MS = 15_000;

export type {
  BrowserAgentActivityState,
  BrowserDevToolsInput,
  BrowserDevToolsPlacement,
  BrowserDevToolsState,
  BrowserFindInput,
  BrowserFindState,
  BrowserFindStopInput,
  BrowserNavState,
  BrowserRect,
  BrowserRuntimeState,
  BrowserShortcutAction,
  BrowserTabState,
  BrowserTabsState,
  BrowserViewHost,
  BrowserViewHostOptions,
};

export {
  browserShortcutAction,
  clampBoundsToWindow,
  isAllowedBrowserURL,
  normalizeBrowserURL,
  remoteBrowserSessionId,
  remoteHostOfBrowserSession,
  sanitizeBrowserTitle,
  sanitizeBrowserURL,
  scaleBoundsForZoom,
  sessionBrowserPartition,
  shouldHandleAppShortcutInBrowserContext,
};

export function createBrowserViewHost(
  options: BrowserViewHostOptions,
): BrowserViewHost {
  const entryReadyTimeoutMs =
    options.entryReadyTimeoutMs ?? DEFAULT_ENTRY_READY_TIMEOUT_MS;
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
  let nextSessionInstanceId = 0;
  const rendererOwnersByViewId = new Map<string, Set<number>>();
  const tabsByWebContentsId = new Map<number, BrowserEntry>();
  const pendingTemporaryPartitionClears = new Set<Promise<void>>();
  const pendingReplDisposes = new Set<Promise<void>>();
  const trackReplDispose = (cleanup: Promise<void>): Promise<void> => {
    const tracked = cleanup.catch((error) => {
      console.warn("browser REPL session disposal failed:", error);
    });
    pendingReplDisposes.add(tracked);
    void tracked.finally(() => pendingReplDisposes.delete(tracked));
    return tracked;
  };
  // Workers whose human explicitly picked the temporary profile this run.
  const explicitTemporarySessionIds = new Set<string>();
  // Workers whose project is always Temporary and that made no choice of their own.
  const projectTemporarySessionIds = new Set<string>();
  // Bumped when a session's browser is torn down, so a creation that was waiting
  // on the project lookup does not bring back a browser that just ended.
  const sessionTeardowns = new Map<string, number>();
  // Bumped when every live link disconnects; a stream start that was waiting
  // must not attach its sink to a link that is gone.
  let liveDisconnects = 0;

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
    if (projectTemporarySessionIds.has(sessionId)) return null;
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
  const HIDDEN_TAB_FREEZE_DELAY_MS = 60_000;
  const isLoopbackTabUrl = (rawUrl: string | undefined): boolean => {
    if (!rawUrl) return false;
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      return (
        host === "localhost" ||
        host === "::1" ||
        host === "[::1]" ||
        host.endsWith(".localhost") ||
        /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
      );
    } catch {
      return false;
    }
  };
  const clearTabFreezeTimer = (entry: BrowserEntry): void => {
    if (entry.freezeTimer) {
      clearTimeout(entry.freezeTimer);
      entry.freezeTimer = undefined;
    }
  };
  const setTabLifecycleFrozen = (entry: BrowserEntry, frozen: boolean): void => {
    clearTabFreezeTimer(entry);
    if (frozen === Boolean(entry.lifecycleFrozen)) return;
    const contents = entry.view.webContents;
    const debug = contents?.debugger;
    if (!debug || contents.isDestroyed?.()) {
      entry.lifecycleFrozen = false;
      return;
    }
    if (frozen) {
      if (contents.isCurrentlyAudible?.() === true) return;
      if (isLoopbackTabUrl(contents.getURL?.())) return;
      if (debug.isAttached?.() || entry.debuggerClaimed) return;
    }
    const attachedHere = !debug.isAttached?.();
    if (attachedHere) {
      try {
        debug.attach?.("1.3");
        entry.debuggerClaimed = false;
        entry.debuggerAttachedByLifecycle = true;
      } catch {
        return;
      }
    }
    entry.lifecycleFrozen = frozen;
    entry.lifecycleCommandsInFlight = (entry.lifecycleCommandsInFlight ?? 0) + 1;
    void Promise.resolve(
      debug.sendCommand?.("Page.setWebLifecycleState", { state: frozen ? "frozen" : "active" }),
    )
      .catch(() => {
        entry.lifecycleFrozen = !frozen;
      })
      .finally(() => {
        entry.lifecycleCommandsInFlight = Math.max(0, (entry.lifecycleCommandsInFlight ?? 1) - 1);
        if (
          entry.debuggerAttachedByLifecycle &&
          entry.lifecycleCommandsInFlight === 0 &&
          !entry.debuggerClaimed &&
          !contents.isDestroyed?.() &&
          debug.isAttached?.()
        ) {
          entry.debuggerAttachedByLifecycle = false;
          try {
            debug.detach?.();
          } catch {
            // Best-effort cleanup if the view was torn down mid-command.
          }
        }
      });
  };
  // Tabs start unthrottled so agents can drive pages nobody is looking at. A
  // session whose panel is hidden and that nothing is using keeps every page's
  // timers, animations and polling at full speed for as long as it stays open,
  // so let Chromium throttle it then (and, after 60 hidden seconds, freeze
  // non-localhost tabs via CDP Page.setWebLifecycleState to reclaim CPU/RAM).
  // Agent commands, browser operations, the mobile stream, network capture,
  // DevTools and audible tabs keep pages unthrottled and active.
  const syncTabThrottling = (session: BrowserSessionEntry): void => {
    const idle =
      !session.live &&
      !session.devtools &&
      isBrowserIdle(session) &&
      ![...session.tabs.values()].some((entry) => entry.networkCapture?.active);
    for (const entry of session.tabs.values()) {
      const contents = entry.view.webContents;
      if (!contents?.setBackgroundThrottling) continue;
      try {
        // Background tabs can yield timers while the panel is open. Only
        // freeze pages when the entire panel is hidden.
        const offscreen = !session.visible || entry.tabId !== session.activeTabId;
        const allowed = idle && offscreen && contents.isCurrentlyAudible?.() !== true;
        if ((entry.backgroundThrottled ?? false) !== allowed) {
          contents.setBackgroundThrottling(allowed);
          entry.backgroundThrottled = allowed;
        }
        if (allowed && !session.visible) {
          if (!entry.lifecycleFrozen && !entry.freezeTimer) {
            entry.freezeTimer = setTimeout(() => {
              entry.freezeTimer = undefined;
              if (entry.backgroundThrottled) setTabLifecycleFrozen(entry, true);
            }, HIDDEN_TAB_FREEZE_DELAY_MS);
            entry.freezeTimer.unref?.();
          }
        } else {
          setTabLifecycleFrozen(entry, false);
        }
      } catch {
        // The page is being torn down; its throttling no longer matters.
      }
    }
  };
  const syncBackgroundThrottling = (session: BrowserSessionEntry): void => {
    syncTabThrottling(session);
    // The panel was shown or hidden, or the phone started or stopped
    // watching: the agent tab in front streams only while someone can see it.
    // This runs after the loop above, so a viewer is unthrottled and unfrozen
    // before it is told to stream again (a throttled page reads hidden).
    for (const entry of session.tabs.values()) {
      if (!entry.remote || !entry.view.webContents) continue;
      try {
        entry.driver().show(session.activeTabId === entry.tabId);
      } catch {
        // The viewer is being torn down; its stream no longer matters.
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
  const anotherPageCovers = (session: BrowserSessionEntry, { x, y, width, height }: BrowserRect): boolean =>
    [...entries.values()].some((other) => {
      const { bounds } = other;
      return other !== session && !other.drawing && !isPanelEmpty(other) &&
        isTabOnScreen(other, activeEntry(other)) &&
        bounds.x < x + width && x < bounds.x + bounds.width && bounds.y < y + height && y < bounds.y + bounds.height;
    });
  // The shell is see-through over a page until its own surface reaches the screen, so look at what it drew.
  const shellCovers = async (session: BrowserSessionEntry, bounds: BrowserRect, waiting: () => boolean): Promise<void> => {
    const { x, y, width, height } = bounds;
    if (options.mainWindow.isMinimized?.() || options.mainWindow.isVisible?.() === false) return;
    // A lagging shell can still show the last tab's surface: let it draw the change first.
    await shellWebContents.executeJavaScript?.(TWO_FRAMES);
    // Only macOS is known to report how solid the shell is.
    if (!options.isMac) return;
    // Near the bottom, where the toolbar's menus do not reach.
    const spot = { x: Math.round(x + width / 2), y: Math.round(y + height * 0.9), width: 1, height: 1 };
    for (const end = Date.now() + SHELL_COVER_WAIT_MS; Date.now() < end && waiting() && !anotherPageCovers(session, bounds); ) {
      const pixel = (await shellWebContents.capturePage(spot)).toBitmap();
      // A translucent window's own surface is about 70% solid; over a page it is fully clear.
      if (pixel.length === 0 || pixel[3]! >= 128) return;
      await new Promise((done) => setTimeout(done, 10));
    }
  };
  const pageDraws = async (entry: BrowserEntry): Promise<void> => {
    for (const end = Date.now() + PAGE_DRAW_WAIT_MS; Date.now() < end; await new Promise((done) => setTimeout(done, 10))) {
      const image = await entry.view.webContents?.capturePage?.({ x: 0, y: 0, width: 1, height: 1 });
      if (!image?.isEmpty()) return;
    }
  };
  // The shell uncovers a returning page on this reply, so it waits until the page has drawn, or has left.
  const oncePlaced = ({ viewId, visible }: BrowserBoundsInput, reply: () => void): void => {
    const session = entries.get(viewId);
    const placing = session?.drawing ?? session?.leaving;
    if (!session || !placing) return reply();
    void placing.then(() => {
      if (entries.get(viewId) === session && session.visible === visible && !session.drawing && !session.leaving) reply();
    });
  };
  const isPanelEmpty = (session: BrowserSessionEntry): boolean => {
    const front = session.tabs.get(session.activeTabId);
    return !front || isBlankBrowserEntry(front);
  };
  // Tabs a blank tab replaced, still drawn in the panel until the shell covers them.
  const lingeringHolds = new WeakMap<BrowserEntry, object>();
  const drawsInPanel = (session: BrowserSessionEntry, entry: BrowserEntry): boolean =>
    isTabOnScreen(session, entry) || lingeringHolds.has(entry);
  const leavingPanel = new WeakSet<BrowserEntry>();
  const isEmptyPage = (session: BrowserSessionEntry, entry: BrowserEntry): boolean =>
    session.tabs.get(entry.tabId) === entry &&
    Boolean(entry.view.webContents) &&
    !entry.stopKeepalive &&
    (isBlankBrowserEntry(entry) || Boolean(entry.state.error));
  const hideEmptyPage = (session: BrowserSessionEntry, entry: BrowserEntry): void => {
    if (leavingPanel.has(entry)) return;
    if (!entry.view.getVisible?.() || entry.view.getBounds?.().x === OFFSCREEN_BOUNDS.x) {
      entry.view.setVisible?.(false);
      return;
    }
    leavingPanel.add(entry);
    // Chromium paints a blank page white, which would flash in dark themes.
    if (isBlankBrowserEntry(entry)) entry.view.setBackgroundColor?.(options.emptyPageColor?.() ?? "#FFFFFF");
    void settlesWithin(shellCovers(session, session.bounds, () => isEmptyPage(session, entry)), SHELL_COVER_WAIT_MS).then(() => {
      leavingPanel.delete(entry);
      if (isEmptyPage(session, entry)) entry.view.setVisible?.(false);
      entry.view.setBackgroundColor?.("#FFFFFF");
    });
  };
  const isAgentNavigatingAction = (action: string): boolean =>
    action === "open" || action === "tab-new" || action === "tab";
  const lastActivityTabId = new WeakMap<BrowserSessionEntry, string | undefined>();
  const resolveAgentActivityTabId = (
    session: BrowserSessionEntry,
    explicitTabId?: string,
  ): string | undefined => {
    if (explicitTabId && session.tabs.has(explicitTabId)) return explicitTabId;
    if (session.agentTargetTabId && session.tabs.has(session.agentTargetTabId)) {
      return session.agentTargetTabId;
    }
    if (session.activeTabId && session.tabs.has(session.activeTabId)) {
      return session.activeTabId;
    }
    return undefined;
  };
  const sessionById = (sessionId: string): BrowserSessionEntry | undefined =>
    entries.get(viewIdsBySessionId.get(sessionId) ?? "");
  const agentTurns = new Map<string, Omit<BrowserAgentTurn, "sessionId">>();
  const inTurn = (sessionId: string): boolean => agentTurns.get(sessionId)?.turn === true;
  const control = createBrowserControl((sessionId, fresh) => {
    const session = sessionById(sessionId);
    if (!session || options.mainWindow.isDestroyed?.()) return;
    // The agent answers no dialogs while a person has the browser.
    if (fresh) for (const tab of session.tabs.values()) tab.releaseHeldDialogs?.();
    emitAgentBrowserActivity(session, "person-control");
  });
  const personControlState = (sessionId: string): Pick<BrowserAgentActivityState, "personControl"> => {
    const hold = control.hold(sessionId);
    return hold ? { personControl: { holdId: hold.id } } : {};
  };
  const emitAgentBrowserActivity = (
    session: BrowserSessionEntry,
    action: string,
    commandId?: string,
    phase?: BrowserAgentActivityState["phase"],
    targetTabId?: string,
    reveal?: boolean,
  ): void => {
    const tabId = resolveAgentActivityTabId(session, targetTabId);
    if (session.agentBrowserCommands > 0) {
      lastActivityTabId.set(session, tabId);
    } else {
      lastActivityTabId.delete(session);
    }
    const turnTabId =
      inTurn(session.sessionId) && !control.hold(session.sessionId) && session.turnTabId && session.tabs.has(session.turnTabId)
        ? session.turnTabId
        : undefined;
    shellWebContents.send("browser:agentActivity", {
      viewId: session.viewId,
      active: session.agentBrowserCommands > 0,
      action,
      ...personControlState(session.sessionId),
      ...(phase ? { phase } : {}),
      ...(commandId ? { commandId } : {}),
      ...(tabId ? { tabId } : {}),
      ...(turnTabId ? { turnTabId } : {}),
      ...(reveal ? { reveal: true } : {}),
    } satisfies BrowserAgentActivityState);
  };
  // A person's press, key or own load on a page: takes over when it lands on a tab the agent used this turn.
  const personActed = (session: BrowserSessionEntry, entry: BrowserEntry): void => {
    const sessionId = session.sessionId;
    const used = session.turnTabIds?.has(entry.tabId) === true;
    const ownFront = entry.tabId === session.activeTabId && !entry.openedByAgent && !used;
    const taskTab = !ownFront && (agentCommandOnTab(session, entry) || (inTurn(sessionId) && used));
    if (control.hold(sessionId)) {
      if (taskTab || session.turnTabIds?.has(entry.tabId) || entry.tabId === session.agentTargetTabId) control.touch(sessionId, entry.tabId);
      return;
    }
    if (!taskTab || agentTurns.get(sessionId)?.composer !== true) return;
    control.take(sessionId);
    control.touch(sessionId, entry.tabId);
  };
  // The run binds to the tab in front before it opens its own, so a tab counts once the agent asks for it, sends it a command, moves to it or ends there.
  const recordTurnTab = (session: BrowserSessionEntry, tabId: string | undefined): void => {
    if (!tabId) return;
    (session.turnTabIds ??= new Set()).add(tabId);
    session.turnTabId = tabId;
  };
  const setAgentTurns = (turns: BrowserAgentTurn[]): void => {
    for (const { sessionId, ...now } of turns) {
      const { turn } = now;
      const before = agentTurns.get(sessionId);
      agentTurns.set(sessionId, now);
      const session = sessionById(sessionId);
      if (!session) continue;
      // Writing to the agent or answering its question gives the browser back.
      const wrote = now.userMessageAt !== undefined && now.userMessageAt !== before?.userMessageAt;
      if (before && (wrote || (before.waiting && turn && !now.waiting))) control.giveBack(sessionId);
      if (before?.turn === turn) continue;
      // The agent stopped: a dialog it left open is the person's to answer.
      if (!turn && !replSessions.hasActiveRun(sessionId)) for (const tab of session.tabs.values()) tab.releaseHeldDialogs?.();
      if (!control.hold(sessionId)) session.turnTabIds = undefined;
      session.turnTabId = undefined;
      if (!options.mainWindow.isDestroyed?.()) emitAgentBrowserActivity(session, "turn");
    }
  };
  const updateAgentBrowserActivityTab = (
    session: BrowserSessionEntry,
    tabId: string | undefined,
    action = "run",
    commandId?: string,
  ): void => {
    if (session.agentBrowserCommands <= 0) return;
    const nextTabId = resolveAgentActivityTabId(session, tabId);
    if (nextTabId === lastActivityTabId.get(session)) return;
    recordTurnTab(session, nextTabId);
    emitAgentBrowserActivity(session, action, commandId, undefined, nextTabId);
  };
  const setAgentBrowserActivity = (
    session: BrowserSessionEntry,
    action: string,
    active: boolean,
    commandId?: string,
    phase?: BrowserAgentActivityState["phase"],
    targetTabId?: string,
    reveal?: boolean,
  ): void => {
    const wasIdle = session.agentBrowserCommands === 0;
    session.agentBrowserCommands = Math.max(
      0,
      session.agentBrowserCommands + (active ? 1 : -1),
    );
    if (active && wasIdle) {
      session.agentPreserveShellFocus = shellWebContents.isFocused?.() === true;
    } else if (!active && session.agentBrowserCommands === 0) {
      session.agentPreserveShellFocus = false;
    }
    if (isAgentNavigatingAction(action)) {
      session.agentNavigatingCommands = Math.max(
        0,
        session.agentNavigatingCommands + (active ? 1 : -1),
      );
    }
    // A person's request on the command's tab that never started (back with
    // no history) must not claim the agent's next load there. A person's
    // navigation already under way, or on another tab, keeps its owner.
    if (active) {
      const target = liveAgentTargetTab(session);
      if (target?.navigationUsage) agentCommandStarted(target.navigationUsage);
    }
    if (session.agentIdleTimer) clearTimeout(session.agentIdleTimer);
    session.agentIdleTimer = undefined;
    if (!active && session.agentBrowserCommands === 0) {
      session.agentIdleTimer = setTimeout(() => releaseIdleAgentTabs(session), agentIdleReleaseMs);
      session.agentIdleTimer.unref?.();
    }
    syncBackgroundThrottling(session);
    if (!active) wakeIfIdle(session);
    if (!active) recordTurnTab(session, lastActivityTabId.get(session));
    emitAgentBrowserActivity(session, action, commandId, phase, targetTabId, reveal);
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
  // The viewer URL and page each agent tab's DevTools window was opened with
  // (agent-devtools-window.ts): a reconnect can move the tab's viewer to
  // another origin, and the window stays the one for the old.
  const agentDevToolsOpened = new WeakMap<BrowserEntry, { viewerUrl: string; page: string }>();
  const agentDevToolsOpenFor = (entry: BrowserEntry | undefined): boolean => {
    const opened = entry && agentDevToolsOpened.get(entry);
    return Boolean(opened && options.agentDevTools?.isOpen(opened.viewerUrl, opened.page));
  };
  const isCloudAgentTab = (session: BrowserSessionEntry, entry: BrowserEntry): boolean =>
    entry.agentTab !== undefined && session.cloudAgentViewer === true;
  const closeAgentDevTools = (entry: BrowserEntry): void => {
    const opened = agentDevToolsOpened.get(entry);
    if (opened) options.agentDevTools?.close(opened.viewerUrl, opened.page);
    agentDevToolsOpened.delete(entry);
  };
  const pushDevToolsState = (
    session: BrowserSessionEntry,
  ): BrowserDevToolsState => {
    const state: BrowserDevToolsState = {
      viewId: session.viewId,
      open: Boolean(session.devtools) || agentDevToolsOpenFor(session.tabs.get(session.activeTabId)),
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

  // Per-entry rather than per-session: sibling opens can settle in any order.
  const opening = new WeakMap<BrowserEntry, AbortController>();
  const pendingPopups = new WeakMap<BrowserEntry, Set<BrowserEntry>>();
  // One panel runtime indexes debugger and frame state by tab ID across all
  // sessions. Never recycle an ID while an earlier session may be draining.
  let nextRuntimeTabNumber = 1;
  const createTab = (
    session: BrowserSessionEntry,
    activate: boolean,
    syncNativeOnActivate = false,
    preferredTabId?: string,
    nativePopup?: { webContents: WebContents; openerTabId: string },
    initialPendingNavigation?: BrowserEntry["pendingNavigation"],
  ): BrowserEntry => {
    if (session.tabs.size > 0) session.livePreviewPending = false;
    if (!preferredTabId && options.agentBrowserRuntime) {
      session.nextTabNumber = Math.max(session.nextTabNumber, nextRuntimeTabNumber);
      nextRuntimeTabNumber = session.nextTabNumber + 1;
    }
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
      ...(nativePopup ? { webContents: nativePopup.webContents } : {}),
    });
    applyBrowserViewBounds(view, OFFSCREEN_BOUNDS, false);
    options.mainWindow.contentView.addChildView(view);
    options.onNativeViewAdded?.();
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
    // Listing a tab before it is in front makes the shell uncover the old page for a moment.
    let comingToFront = activate;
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
    view.webContents.on("dom-ready", () => {
      if (isCurrentEntry()) reconcileTabZoom(session, entry);
      applyScrollbarStyle();
    });
    view.webContents.on("zoom-changed", () => {
      markUserZoomOverride(entry);
      applyScrollbarStyle();
    });

    const state: BrowserNavState = emptyNavState(session.viewId);
    const entry: BrowserEntry = {
      sessionId: session.sessionId,
      tabId,
      view,
      driver: () => tabDriver(session, entry),
      ready: Promise.resolve(),
      state,
      ...(initialPendingNavigation ? { pendingNavigation: initialPendingNavigation } : {}),
      findState: {
        viewId: session.viewId,
        tabId,
        query: "",
        activeMatchOrdinal: 0,
        matches: 0,
        finalUpdate: true,
      },
      annotationEnabled: false,
      annotationRun: 0,
      annotationSessions: new Map(),
      documentGeneration: 0,
      navigationGeneration: 0,
      blockedNavigationGeneration: 0,
      ...(nativePopup ? { isPopup: true } : {}),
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
      for (const key of entry.annotationSessions.keys()) releaseAnnotation(entry, key, "closed");
      if (!isCurrentEntry()) return;
      if (session.profileReplacing) {
        session.tabs.delete(tabId);
        tabsByWebContentsId.delete(closedContents.id);
        return;
      }
      closeTab(session, tabId, nativePopup?.openerTabId, true, closedContents);
    });
    view.webContents.on("render-process-gone", () => {
      if (!isCurrentEntry()) return;
      replSessions.onTabCrashed(session, entry);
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
    // Usage counts: who started each main-frame navigation, decided when it
    // starts and counted once when it commits (navigation-usage.ts). Only the
    // kind is sent, never the address. A remote viewer tab is judged by its
    // remote reports instead (onRemoteTabReport).
    const navigationUsage = (entry.navigationUsage ??= newNavigationUsage());
    const agentActiveHere = () => agentCommandOnTab(session, entry);
    const sendNavigationUsage = (kind: NavigationUsageKind | undefined) => {
      if (kind && isCurrentEntry()) shellWebContents.send("browser:usage", kind);
    };
    view.webContents.on("did-start-navigation", (event, _url, _inPlace, legacyMainFrame) => {
      const details = event as unknown as { isMainFrame?: boolean; initiator?: unknown };
      if (!(details.isMainFrame ?? legacyMainFrame) || entry.agentTab !== undefined) return;
      navigationStarted(navigationUsage, {
        agentActive: agentActiveHere(),
        frameInitiated: details.initiator != null,
      });
    });
    let loadedByAgent = false;
    const canOpenSessionLink = () =>
      isCurrentEntry() &&
      !session.profileReplacing &&
      session.visible &&
      session.activeTabId === entry.tabId &&
      !agentActiveHere();
    const openSessionLink = async (url: string): Promise<void> => {
      if (!canOpenSessionLink()) return;
      if (loadedByAgent) {
        const documentGeneration = entry.documentGeneration;
        const activated = await view.webContents
          .executeJavaScript("navigator.userActivation.hasBeenActive")
          .catch(() => false);
        if (!activated || !canOpenSessionLink() || entry.documentGeneration !== documentGeneration) return;
      }
      options.openSessionLink?.(url);
    };
    let lastUserInputAt = -Infinity;
    const openArtifactLink = (url: string): void => {
      if (!session.visible || session.activeTabId !== entry.tabId || agentActiveHere()) return;
      if (performance.now() - lastUserInputAt > LINK_INPUT_WINDOW_MS) return;
      lastUserInputAt = -Infinity;
      // The page offers a download unless it loses focus soon after the click.
      shellWebContents.focus();
      options.openSessionLink?.(url);
    };
    view.webContents.on("did-navigate", () => {
      // Opening it already reports about:blank once.
      if (view.webContents.getURL() !== "about:blank") entry.blankPopup = undefined;
      lastUserInputAt = -Infinity;
      if (isCurrentEntry()) {
        reconcileTabZoom(session, entry);
      }
      if (entry.agentTab !== undefined) return;
      const { inFlight } = navigationUsage;
      loadedByAgent = inFlight === "agent" || (inFlight === "none" && session.previewTabId === entry.tabId);
      sendNavigationUsage(
        navigationCommitted(navigationUsage, { agentActive: agentActiveHere(), frameInitiated: false }),
      );
    });
    view.webContents.on("did-navigate-in-page", (_event, _url, isMainFrame) => {
      if (!isMainFrame || entry.agentTab !== undefined) return;
      sendNavigationUsage(
        navigationCommitted(navigationUsage, { agentActive: agentActiveHere(), frameInitiated: true }),
      );
    });
    view.webContents.on("did-fail-load", (_event, _code, _description, _url, isMainFrame) => {
      if (isMainFrame) navigationFailed(navigationUsage);
    });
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
      () => session.activeTabId === entry.tabId,
      (url) => void openSessionLink(url),
      openArtifactLink,
      webPreferences,
      (windowOptions, details) => {
        const popupPendingUrl =
          details.url && details.url !== "about:blank" && isAllowedBrowserURL(details.url, options.rendererOrigin)
            ? details.url
            : undefined;
        const popupPending = popupPendingUrl
          ? { url: popupPendingUrl, ...(windowOptions.webContents ? { adopted: true } : {}) }
          : undefined;
        // Adopt Electron's exact guest, rather than creating an unrelated
        // WebContents. Chromium then preserves the WindowProxy and opener.
        const popup = createTab(
          session, false, false, undefined,
          windowOptions.webContents
            ? { webContents: windowOptions.webContents, openerTabId: entry.tabId }
            : undefined,
          popupPending,
        );
        popup.isPopup = true;
        if (!details.url || details.url === "about:blank") popup.blankPopup = true;
        // Capture this before setImmediate: the opener can finish in between.
        const background = entry.openedByAgent === true &&
          session.agentTargetTabId !== entry.tabId && session.activeTabId !== entry.tabId;
        const ownedByAgent =
          entry.openedByAgent === true ||
          (session.agentTargetTabId === entry.tabId && session.agentBrowserCommands > 0);
        if (ownedByAgent) {
          const family = pendingPopups.get(entry);
          if (family) {
            family.add(popup);
            pendingPopups.set(popup, family);
          }
          popup.openedByAgent = true;
          initAgentTabZoom(popup);
        }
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
          })
            .catch(() => undefined)
            .finally(() => {
              if (popupPending && popup.pendingNavigation === popupPending) {
                popup.pendingNavigation = undefined;
                if (isCurrentEntry()) {
                  pushTabsState(options, session);
                  if (session.activeTabId === popup.tabId) pushNavState(options, popup);
                }
              }
            });
        }
        // The native guest is still being initialized inside createWindow.
        // Defer queries/layout until Electron has returned from that callback.
        setImmediate(() => {
          if (!isCurrentEntry() || session.tabs.get(popup.tabId) !== popup) return;
          // A popup from the agent's tab becomes the agent's. It comes to the
          // front unless the agent opened it from a tab the person is not
          // looking at.
          const fromAgent = !background && session.agentTargetTabId === entry.tabId;
          if (fromAgent) {
            session.agentTargetTabId = popup.tabId;
            updateAgentBrowserActivityTab(session, popup.tabId);
          }
          if (!background && (!fromAgent || session.activeTabId === entry.tabId))
            activateTab(session, popup.tabId, false);
          replSessions.onPopupCreated(session, entry, popup);
          if (!background) queueNativeActiveTabSync(session);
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
        if (isCurrentEntry() && !comingToFront) pushTabsState(options, session);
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
      () => hideEmptyPage(session, entry),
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
      // Usage counts: the remote page moved. The first report is the viewer
      // catching up, not a navigation.
      if (entry.remote && report.url && report.url !== entry.remote.url) {
        const kind = remotePageMoved((entry.navigationUsage ??= newNavigationUsage()), {
          agentActive: agentCommandOnTab(session, entry),
        });
        if (kind) shellWebContents.send("browser:usage", kind);
      }
      const annotatedPage = annotationPageKey(entry);
      entry.remote = report;
      entry.agentTab ||= report.tabId;
      if (session.activeTabId === entry.tabId && annotationPageKey(entry) !== annotatedPage) {
        pushAnnotationState(options, entry);
      }
      if (entry.pendingRemoteURL && report.tabs.some(({ id }) => id === report.tabId)) {
        const pending = entry.pendingRemoteURL;
        entry.pendingRemoteURL = undefined;
        void runInRemoteViewer(entry, `navigate(${JSON.stringify(pending)})`);
      }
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
    entry.picker = createElementPicker(entry, () =>
      cancelAnnotation(options, entry, "failed", session.activeTabId === entry.tabId));
    entry.agentDebugger = watchPersonInput(view.webContents, () => personActed(session, entry), (method) => {
      if (session.agentBrowserCommands > 0) (session.turnTabIds ??= new Set()).add(entry.tabId);
      return entry.annotationEnabled && method.startsWith("Input.") ? entry.picker?.pauseForAgent() : undefined;
    });
    entry.releaseHeldDialogs = wireJavaScriptDialogs(
      view.webContents,
      () =>
        !control.hold(entry.sessionId) &&
        (entry.openedByAgent === true
          ? inTurn(entry.sessionId) || replSessions.hasActiveRun(entry.sessionId)
          : replSessions.isRunDrivingTab(entry.sessionId, entry.tabId)),
    );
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
          personDevtoolsAction(session, "toggle"),
        ).catch(() => undefined);
      },
      undefined,
      undefined,
      undefined,
      (id) => shellWebContents.send(APP_SHORTCUT_PRESSED_CHANNEL, id),
    );
    view.webContents.on("input-event", (_event, input) => {
      if (isLinkInput(input) && !agentActiveHere()) lastUserInputAt = performance.now();
      if (
        !isCurrentEntry() ||
        !session.agentPreserveShellFocus ||
        (input.type !== "mouseDown" && input.type !== "gestureTapDown")
      )
        return;
      if (
        session.agentNavigatingCommands > 0 &&
        session.agentBrowserCommands === session.agentNavigatingCommands
      ) {
        session.agentPreserveShellFocus = false;
        if (!view.webContents.isFocused?.()) view.webContents.focus();
      }
    });
    view.webContents.on("focus", () => {
      if (!isCurrentEntry()) return;
      const agentNavigationFocus =
        session.agentBrowserCommands > 0 &&
        session.agentPreserveShellFocus &&
        (entry.pendingNavigation !== undefined ||
          entry.navigationUsage?.inFlight === "agent" ||
          (session.agentNavigatingCommands > 0 &&
            entry.view.webContents.isLoading()));
      if (agentNavigationFocus && !shellWebContents.isDestroyed?.()) {
        if (options.mainWindow.isFocused?.() !== false) {
          shellWebContents.focus();
        }
        return;
      }
      session.agentPreserveShellFocus = false;
      lastFocusedViewId = session.viewId;
      lastUsedViewId = session.viewId;
      shellWebContents.send("browser:pageFocus", session.viewId);
    });
    attachBrowserShortcuts(view.webContents, () => session, true);
    // A newly-created WebContentsView reports about:blank before its renderer
    // has actually been initialized. CDP commands can hang until that initial
    // document has completed, so make readiness explicit for every tab.
    entry.ready = nativePopup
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
      comingToFront = false;
      pushTabsState(options, session);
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
        instanceId: ++nextSessionInstanceId,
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
        agentNavigatingCommands: 0,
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
          if (!options.mainWindow.isDestroyed?.()) destroyTabView(entry);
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

  // Refreshes the project's Temporary policy for a session with no live browser
  // and no choice of its own; a live browser keeps the profile it opened with.
  const resolveProjectTemporary = async (sessionId: string): Promise<void> => {
    const lookup = options.isProjectBrowserTemporary;
    if (!lookup || viewIdsBySessionId.has(sessionId)) return;
    if (options.browserProfileStore?.getSessionProfileId(sessionId) !== undefined) return;
    const temporary = await lookup(sessionId).catch(() => false);
    if (viewIdsBySessionId.has(sessionId)) return;
    if (temporary) projectTemporarySessionIds.add(sessionId);
    else projectTemporarySessionIds.delete(sessionId);
  };

  const ensureSessionReady = async (
    sessionId: string,
    rendererId?: number,
    isUnavailable?: () => boolean,
    createInitialTab = true,
    signal?: AbortSignal,
  ): Promise<BrowserSessionEntry> => {
    const teardown = sessionTeardowns.get(sessionId) ?? 0;
    await resolveProjectTemporary(sessionId);
    throwIfAborted(signal);
    if (disposePromise || (sessionTeardowns.get(sessionId) ?? 0) !== teardown) {
      throw browserError("BROWSER_SESSION_ENDED", "Browser session ended while it was opening");
    }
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
  const startKeepalive = (
    entry: BrowserEntry,
    screencastParams: Record<string, unknown> = AGENT_KEEPALIVE_SCREENCAST,
  ): void => {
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
    void debug.sendCommand("Page.startScreencast", screencastParams).catch(stop);
  };

  // Stops what keeps the agent's tab working out of sight: the keepalive
  // screencast and focus emulation (a page in the panel, or one the agent
  // left, must report its real focus).
  const releaseAgentTab = (entry: BrowserEntry): void => {
    entry.stopKeepalive?.();
    if (!entry.focusEmulation) return;
    entry.focusEmulation = undefined;
    const debug = entry.view.webContents.debugger;
    if (debug?.isAttached())
      void debug.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: false }).catch(() => undefined);
  };

  // The agent's own tab, drawn before: leaving the panel it can keep drawing
  // out of sight at once, with no priming.
  const isAgentsDrawnTab = (session: BrowserSessionEntry, entry: BrowserEntry): boolean =>
    Boolean(options.agentBrowserRuntime) &&
    session.agentTargetTabId === entry.tabId &&
    entry.agentTab === undefined;

  // Visible, at its size, outside the window, with keepalive running.
  const parkAgentTabDrawing = (session: BrowserSessionEntry, entry: BrowserEntry): void => {
    // Show before moving, so Chromium takes the new bounds.
    entry.view.setVisible?.(true);
    reconcileTabZoom(session, entry, { parked: true });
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
      if (!drawing || entry.agentTab !== undefined || drawsInPanel(session, entry)) continue;
      if (session.live?.tabId === entry.tabId) continue;
      applyBrowserViewBounds(entry.view, OFFSCREEN_BOUNDS, false);
    }
  };

  // The agent's tab, when the person is not looking at it, stays drawing where
  // they cannot see it: visible, at the panel's size, moved outside the window.
  // Chromium draws nothing for a view outside its window (CDP screenshots time
  // out), so a keepalive screencast keeps it drawing; and Chromium drops CDP
  // clicks on a page that was never on screen, unless the tab has focus
  // emulation (emulateAgentFocus), which every agent command out of sight turns
  // on. So it never needs to enter the window: the shell is see-through, and a
  // page put under it shows. Measured on Electron 44.7 / macOS.
  const keepAgentTabPainted = async (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
  ): Promise<void> => {
    // Only one agent tab draws offscreen: one it left goes back to parked.
    for (const other of session.tabs.values()) {
      if (other === entry || (!other.stopKeepalive && !other.focusEmulation)) continue;
      const drawing = Boolean(other.stopKeepalive);
      releaseAgentTab(other);
      if (drawing && other.tabId !== session.activeTabId)
        applyBrowserViewBounds(other.view, OFFSCREEN_BOUNDS, false);
    }
    if (entry.agentTab !== undefined || drawsInPanel(session, entry)) return;
    // The live stream already keeps the tab in front drawing offscreen.
    if (session.live && entry.tabId === session.activeTabId) return;
    const size = session.visible && session.bounds.width > 0 && session.bounds.height > 0
      ? session.bounds
      : session.lastVisibleSize ?? OFFSCREEN_BOUNDS;
    const useDesktopOffscreen =
      entry.openedByAgent === true &&
      entry.zoomPolicy !== "user-override" &&
      entry.zoomPolicy !== "explicit-viewport" &&
      size.width < DESKTOP_FIT_MIN_PANEL_WIDTH;
    const parked = useDesktopOffscreen
      ? OFFSCREEN_BOUNDS
      : {
          x: OFFSCREEN_BOUNDS.x,
          y: OFFSCREEN_BOUNDS.y,
          width: Math.round(size.width),
          height: Math.round(size.height),
        };
    // Show before moving, so Chromium takes the new bounds.
    entry.view.setVisible?.(true);
    reconcileTabZoom(session, entry, { parked: true });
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
      session.nativeFrameScoped = false;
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
    // `browser_run` only: wait for the page to arrive, not to fully load.
    runSignal?: AbortSignal,
    background = false,
    nativeSignal?: AbortSignal,
  ): Promise<BrowserEntry> => {
    assertTabsNotReplacing(session);
    throwIfAborted(runSignal ?? nativeSignal);
    return withBrowserOperation(session, async () => {
      let normalizedURL: string | undefined;
      if (url) {
        const normalized = normalizeBrowserURL(url);
        if (!isAllowedBrowserURL(normalized.href, options.rendererOrigin)) {
          throw browserError("NAVIGATION_FAILED", "Unsupported browser URL");
        }
        normalizedURL = normalized.href;
      }
      const initialPending = normalizedURL ? { url: normalizedURL } : undefined;
      const entry = createTab(
        session,
        activate,
        syncNativeOnActivate,
        undefined,
        undefined,
        initialPending,
      );
      const agentTabBefore = session.agentTargetTabId;
      // A tab the session's terminal opens (`ao preview`, a link clicked in
      // it) is the agent's from the start, before its page can open popups.
      if (preview) session.previewTabId = entry.tabId;
      if (forAgent) {
        entry.openedByAgent = true;
        initAgentTabZoom(entry);
      }
      if (preview || (forAgent && !background)) {
        session.agentTargetTabId = entry.tabId;
        updateAgentBrowserActivityTab(session, entry.tabId);
      }
      registerBrowserSignalWatcher(session);
      const closed = forAgent ? new AbortController() : undefined;
      const lifetime = runSignal ?? nativeSignal;
      const openingSignal = closed && lifetime
        ? AbortSignal.any([lifetime, closed.signal])
        : closed?.signal ?? lifetime;
      let initializing = forAgent;
      const children = new Set<BrowserEntry>();
      if (closed) {
        if (background) pendingPopups.set(entry, children);
        opening.set(entry, closed);
        if (runSignal) runSignal = openingSignal;
      }
      if (normalizedURL) {
        pushTabsState(options, session, { kind: reason, tabId: entry.tabId });
      }
      try {
        await abortableBrowserResult(entry.ready, openingSignal);
        throwIfAborted(openingSignal);
        if (session.tabs.get(entry.tabId) !== entry)
          throw browserError("TAB_NOT_FOUND", "Tab closed during initialization");
        // Register only on the new agent-owned blank document. Legacy engines
        // have no early guard. A failed opt-in must never fall through to loadURL.
        const manager =
          forAgent && !session.hostId && !options.agentBrowserRuntime?.onAgentBrowser?.(session.sessionId)
            ? options.agentBrowserRuntime?.getFrameManager?.()
            : undefined;
        if (manager?.registerPressGuard) {
          const contents = entry.view.webContents;
          const debug = contents.debugger;
          const checkBlank = () => {
            throwIfAborted(openingSignal);
            if (session.tabs.get(entry.tabId) !== entry || !entry.openedByAgent ||
                entry.view.webContents !== contents || contents.isDestroyed?.() ||
                contents.debugger !== debug || !isBlankBrowserEntry(entry) ||
                entry.pendingNavigation !== initialPending)
              throw browserError("BROWSER_TARGET_MISMATCH", "New tab changed during press guard registration");
          };
          checkBlank();
          entry.debuggerClaimed = true;
          if (!debug.isAttached()) debug.attach("1.3");
          const identifier = await abortableBrowserResult(
            manager.registerPressGuard(debug, openingSignal), openingSignal,
          );
          checkBlank();
          if (!identifier?.trim() || !debug.isAttached())
            throw browserError("BROWSER_COMMAND_FAILED", "New tab press guard was not confirmed");
        }
        initializing = false;
        reconcileTabZoom(session, entry);
        if (normalizedURL) {
          if (entry.pendingNavigation !== initialPending) return entry;
          const navigation = navigateEntry(entry, normalizedURL);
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
          if (!runSignal) {
            await navigation;
            return entry;
          }
          const contents = entry.view.webContents;
          let arrive = (): void => undefined;
          let timer: NodeJS.Timeout | undefined;
          const arrival = new Promise<void>((resolve, reject) => {
            const fail = (message: string) => reject(browserError("NAVIGATION_FAILED", message));
            arrive = resolve;
            contents.on("did-navigate", arrive);
            timer = setTimeout(arrive, AGENT_PAGE_ARRIVAL_TIMEOUT_MS);
            navigation.then(
              ({ error }) => {
                // Chromium ends a download or a 204 with a bare ERR_FAILED.
                if (error && !error.startsWith("ERR_FAILED")) fail(`openTab failed: ${error}`);
                else if (!isBlankBrowserEntry(entry)) resolve();
                // Still loading: another navigation took over, so wait for its page.
                else if (!contents.isLoading()) fail("openTab opened no page: it may be a download or an empty response");
              },
              () => fail("openTab failed: the tab was closed"),
            );
          });
          arrival.catch(() => undefined); // It can still fail after a cancel.
          try {
            await abortableBrowserResult(arrival, runSignal);
          } finally {
            clearTimeout(timer);
            contents.removeListener?.("did-navigate", arrive);
          }
        } else {
          pushTabsState(options, session, { kind: reason, tabId: entry.tabId });
        }
        throwIfAborted(runSignal);
        return entry;
      } catch (error) {
        if ((runSignal || forAgent) && session.agentTargetTabId === entry.tabId) {
          session.agentTargetTabId = agentTabBefore;
          updateAgentBrowserActivityTab(session, agentTabBefore);
        }
        for (const popup of children) {
          if (session.tabs.get(popup.tabId) === popup && session.activeTabId !== popup.tabId)
            closeTab(session, popup.tabId);
        }
        if (session.tabs.get(entry.tabId) === entry && session.activeTabId !== entry.tabId &&
            (initializing
              ? entry.openedByAgent && entry.pendingNavigation === initialPending && isBlankBrowserEntry(entry)
              : runSignal && (background || !runSignal.aborted)))
          closeTab(session, entry.tabId);
        throw error;
      } finally {
        opening.delete(entry);
        pendingPopups.delete(entry);
        for (const popup of children) pendingPopups.delete(popup);
        if (initialPending && entry.pendingNavigation === initialPending) {
          entry.pendingNavigation = undefined;
          if (entries.get(session.viewId) === session && session.tabs.get(entry.tabId) === entry) {
            pushTabsState(options, session);
            if (session.activeTabId === entry.tabId) pushNavState(options, entry);
          }
        }
      }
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
      const entry = createTab(session, false, false, id);
      entry.agentTab = agentTab;
      entry.listed = listed;
      if (activate) activateTab(session, id, false);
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
      const asked = page.url ? undefined : session.personAgentPages?.shift();
      if (asked) clearTimeout(asked.timer);
      void openAgentTab(session, url.href, id, asked !== undefined || (inUse && id === followed), page).then(
        () => {
          const opened = [...session.tabs.values()].find((tab) => tab.agentTab === id);
          if (opened) asked?.resolve(opened);
          else asked?.reject(cloudTabClosed());
        },
        (error) => asked?.reject(error),
      );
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

  const cloudTabClosed = () => browserError("BROWSER_TARGET_UNAVAILABLE", "The Cloud browser's tab closed");

  // Rejects when the sandbox's browser did not start: its viewer then has no
  // script, and a tab opened for it goes again.
  const showAgentBrowser = async (session: BrowserSessionEntry, url: string): Promise<BrowserEntry> => {
    const agentTabs = () => [...session.tabs.values()].filter((tab) => tab.agentTab !== undefined);
    const existing = agentTabs().find((tab) => tab.tabId === session.activeTabId) ?? agentTabs()[0];
    let shown = existing;
    if (existing) {
      const viewer = new URL(url);
      if (existing.agentTab) viewer.searchParams.set("tab", existing.agentTab);
      const load = existing.viewer !== undefined || !(await viewerRuns(existing));
      if (session.tabs.get(existing.tabId) !== existing) throw cloudTabClosed();
      existing.viewer = undefined;
      activateTab(session, existing.tabId);
      if (load) await withBrowserOperation(session, () => navigateEntry(existing, viewer.href));
    } else {
      const opening = openAgentTab(session, url, "", true);
      shown = agentTabs()[0];
      await opening;
    }
    const runs = shown !== undefined && (await viewerRuns(shown));
    if (!shown || session.tabs.get(shown.tabId) !== shown) throw cloudTabClosed();
    if (runs) return shown;
    if (!existing) await closeAgentTab(session, shown.tabId, false);
    throw browserError("NAVIGATION_FAILED", "The Cloud browser did not start");
  };

  // The viewer's own + button is the one way in that every sandbox image has.
  const openPersonAgentPage = async (session: BrowserSessionEntry, url: string): Promise<BrowserEntry> => {
    const connected = [...session.tabs.values()].filter((tab) => tab.remote?.tabs.length || tab.remote?.closed);
    const via = connected.find((tab) => tab.tabId === session.activeTabId) ?? connected[0];
    if (!via || !(await viewerRuns(via))) return showAgentBrowser(session, url);
    const waiting = (session.personAgentPages ??= []);
    return new Promise<BrowserEntry>((resolve, reject) => {
      const asked = {
        resolve,
        reject,
        timer: setTimeout(() => {
          waiting.splice(waiting.indexOf(asked), 1);
          reject(browserError("NAVIGATION_FAILED", "The Cloud browser did not open a tab"));
        }, 8_000),
      };
      waiting.push(asked);
      void via.view.webContents.executeJavaScript('document.getElementById("newtab").click()').catch(() => undefined);
    });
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

  const detachAgentTabs = (session: BrowserSessionEntry): BrowserTabsState => {
    const agentTabIds = [...session.tabs.values()]
      .filter((entry) => entry.agentTab !== undefined)
      .map((entry) => entry.tabId);
    if (!agentTabIds.length) return listTabs(session);
    session.agentTabsClosed = undefined;
    const preserveUserTab = [...session.tabs.values()].find(
      (entry) => entry.agentTab === undefined,
    )?.tabId;
    for (const tabId of agentTabIds) {
      if (!session.tabs.has(tabId)) continue;
      if (session.nativeActiveTabId === tabId) session.nativeActiveTabId = undefined;
      closeTab(session, tabId, preserveUserTab, false);
    }
    return listTabs(session);
  };

  const teardownRetainedSession = (session: BrowserSessionEntry): void => {
    for (const entry of session.tabs.values()) {
      cancelAnnotation(options, entry, "disabled");
      disposeNetworkCapture(entry, "session-closed");
      clearNetworkCapture(entry);
    }
    session.networkTabId = undefined;
    if (session.profileSwitching || session.profileReplacing) {
      session.pendingAgentTabDetach = true;
    } else {
      detachAgentTabs(session);
    }
    if (session.agentIdleTimer) {
      clearTimeout(session.agentIdleTimer);
      session.agentIdleTimer = undefined;
    }
    releaseIdleAgentTabs(session);
    session.nativeActiveTabId = undefined;
    session.nativeFrameScoped = undefined;
    session.snapshotDeltaBaseline = undefined;
    syncTabThrottling(session);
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
        page: () => {
          const url = webContents.getURL();
          const blank = !url || url === "about:blank";
          const pendingUrl = entry.pendingNavigation?.url ?? entry.navigatingUrl;
          // Suppress the internal about:blank bootstrap load on a fresh blank tab
          // so clicking "+" or clearing a preview never flashes a loading indicator.
          const isLoading = blank
            ? Boolean(pendingUrl)
            : webContents.isLoading() || Boolean(entry.pendingNavigation) || Boolean(entry.navigatingUrl);
          return {
            url,
            title: webContents.getTitle(),
            canGoBack: webContents.canGoBack(),
            canGoForward: webContents.canGoForward(),
            isLoading,
          };
        },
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
        if (entry.remote?.tabs.length || entry.remote?.closed) void runInRemoteViewer(entry, `navigate(${JSON.stringify(href)})`);
        else entry.pendingRemoteURL = href;
        return pushNavState(options, entry);
      },
      // Offscreen tabs stay "visible" to their pages, and the agent's Chrome
      // paints only its front page: the viewer streams, and brings its page to
      // the front, only while its tab is the one shown. Shown for the first
      // time, the tab loads its viewer (openAgentTab).
      // It streams only while the panel is on screen or the phone watches it
      // (session.live); syncBackgroundThrottling re-runs this when either
      // changes. A viewer that reloaded reports shown: false again.
      show: (shown) => {
        if (shown) loadViewer(session, entry);
        const streaming = shown && (session.visible || session.live !== undefined);
        if (entry.remote && (entry.remote.shown !== streaming || entry.streaming !== streaming)) {
          entry.streaming = streaming;
          void runInRemoteViewer(entry, `show(${streaming})`);
        }
      },
      // Never through agent-browser, which never sees agent tabs: the page
      // closes in the agent browser too.
      close: () => closeAgentTab(session, entry.tabId, true),
    };
  };

  function parkTab(session: BrowserSessionEntry, tab: BrowserEntry): void {
    lingeringHolds.delete(tab);
    // The agent's tab keeps drawing out of sight, so a command already
    // running on it (a screenshot) still gets a painted page.
    if (isAgentsDrawnTab(session, tab) && session.agentBrowserCommands > 0)
      parkAgentTabDrawing(session, tab);
    else applyBrowserViewBounds(tab.view, OFFSCREEN_BOUNDS, false);
  }

  function parkLingeringTabs(session: BrowserSessionEntry): void {
    for (const tab of session.tabs.values()) if (lingeringHolds.has(tab)) parkTab(session, tab);
  }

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
    const lingering =
      previous && previous !== next && isTabOnScreen(session, previous) && isBlankBrowserEntry(next)
        ? previous
        : undefined;
    if (previous && previous !== next && !lingering) parkTab(session, previous);
    lingeringHolds.delete(next);
    if (!isBlankBrowserEntry(next)) parkLingeringTabs(session);
    session.activeTabId = tabId;
    if (session.visible && previous !== next) syncTabThrottling(session);
    if (previous && previous !== next) {
      if (next.agentTab !== undefined && previous.findState.query) {
        previous.view.webContents.stopFindInPage("clearSelection");
        resetFindState(previous, false);
      }
      previous.driver().show(false);
      // A hidden tab's composer cannot be seen, so its dictation finishes, as
      // leaving the app does; the final wording still reaches the page, unless
      // an agent tab is involved (below): then the words so far are kept.
      if (previous.annotationEnabled && previous.annotationDictation)
        previous.view.webContents.send("browser:annotation:stopDictation");
      followAnnotation(previous, next);
    }
    if (previous !== next && (previous?.agentTab !== undefined || next.agentTab !== undefined)) {
      for (const entry of session.tabs.values()) {
        if (entry !== next) cancelAnnotation(options, entry, "navigation", true, true);
      }
      pushAnnotationState(options, next);
    }
    next.driver().show(true);
    if (session.devtools && (
      isBlankBrowserEntry(next) || agentDevToolsOpenFor(next) || isCloudAgentTab(session, next)
    )) destroyDevTools(session);
    applySessionBounds(session, next);
    pushNavState(options, next);
    pushFindState(next);
    if (notify) pushTabsState(options, session, { kind: "selected", tabId });
    // An agent tab's DevTools window is open or not per tab.
    if (session.devtools || agentDevToolsOpenFor(previous) || agentDevToolsOpenFor(next)) pushDevToolsState(session);
    if (session.devtools && session.devtools.desiredTabId !== tabId) {
      void retargetDevTools(session, tabId).catch(() => undefined);
    }
		if (session.live && session.live.tabId !== tabId) {
			void retargetLiveStream(session).catch((error) =>
				session.live?.sink.error("BROWSER_CAPTURE_UNAVAILABLE", error instanceof Error ? error.message : "Browser capture failed"),
			);
		}
    if (lingering) {
      const hold = {};
      lingeringHolds.set(lingering, hold);
      const held = () => lingeringHolds.get(lingering) === hold;
      void settlesWithin(shellCovers(session, session.bounds, () => held() && isPanelEmpty(session)), SHELL_COVER_WAIT_MS).then(() => {
        if (!held()) return;
        if (entries.get(session.viewId) === session && session.tabs.get(lingering.tabId) === lingering) parkTab(session, lingering);
      });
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
    opening.get(tab)?.abort();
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
    const replacement = nextTabId ? session.tabs.get(nextTabId) : undefined;
    const leftBounds = session.bounds;
    const leavesBareWindow =
      !closedContents &&
      isTabOnScreen(session, tab) &&
      !isBlankBrowserEntry(tab) &&
      (!replacement || isBlankBrowserEntry(replacement));
    // A destroyed guest's native view must not be laid out as the previous
    // active tab. Remove it before activating the surviving opener.
    if (closedContents) {
      session.tabs.delete(tabId);
      if (wasActive && tab.annotationEnabled) {
        shellContents(options).send("browser:annotation:canceled", { viewId: session.viewId, reason: "navigation" });
      }
    }
    if (nextTabId) activateTab(session, nextTabId, false);
    if (closedContents && replacement) followAnnotation(tab, replacement);
    const wasCapturing = tab.networkCapture?.active;
    disposeNetworkCapture(tab, "tab-closed");
    if (session.networkTabId === tabId) session.networkTabId = undefined;
    if (wasLastTab)
      unregisterBrowserSignalWatcher(session, closedContents?.session);
    session.tabs.delete(tabId);
    // The replacement was selected while capture still exempted every tab.
    if (wasCapturing) syncTabThrottling(session);
    tabsByWebContentsId.delete(closedContents?.id ?? tab.view.webContents.id);
    replSessions.onTabClosed(session, tabId);
    if (closedContents) {
      closeAgentDevTools(tab);
      options.mainWindow.contentView.removeChildView?.(tab.view);
      if (session.nativeActiveTabId === tabId)
        session.nativeActiveTabId = undefined;
      session.snapshotDeltaBaseline = undefined;
    } else if (!leavesBareWindow) {
      destroyTabView(tab);
    }
    if (session.tabs.size === 0) {
      options.credentialFiller?.forget(session.sessionId);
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
    if (replacement && focus) {
      lastUsedViewId = session.viewId;
      lastFocusedViewId = session.viewId;
      if (isBlankBrowserEntry(replacement)) {
        focusLocation(session);
      } else {
        applySessionBounds(session, replacement);
        replacement.view.webContents.focus();
      }
    }
    if (leavesBareWindow) {
      holdClosedPage(session, tab);
      void settlesWithin(shellCovers(session, leftBounds, () => session.heldPage === tab && isPanelEmpty(session)), SHELL_COVER_WAIT_MS).then(() => destroyHeldPage(session, tab));
    }
    const state = listTabs(session, { kind: "closed", tabId, ...(closedTab ? { tab: closedTab } : {}) });
    shellContents(options).send("browser:tabsState", state);
    return state;
  }

  const openUserTab = async (
    session: BrowserSessionEntry,
    url?: string,
    preview = false,
    forAgent = false,
  ): Promise<BrowserTabsState> => {
    if (!options.agentBrowserRuntime) {
      await openTab(session, url, true, "opened", false, preview, forAgent);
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
      await openTab(session, url, true, "opened", false, preview, forAgent);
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
    const entry = activeEntry(session);
    if (entry.agentTab !== undefined) {
      const contents = entry.view.webContents;
      if (!options.isAgentBrowserUrl?.(contents.getURL())) return;
      contents.focus();
      const modifier = options.isMac ? "metaKey" : "ctrlKey";
      void contents.executeJavaScript(
        `document.dispatchEvent(new KeyboardEvent("keydown", { key: "f", ${modifier}: true, bubbles: true, cancelable: true }))`,
      ).catch(() => undefined);
      return;
    }
    if (typeof shellWebContents.isFocused === "function") {
      if (!shellWebContents.isFocused()) shellWebContents.focus();
    } else {
      shellWebContents.focus();
    }
    shellWebContents.send("browser:findOpen", publicFindState(entry));
  };
  function attachBrowserShortcuts(
    contents: Pick<WebContents, "on">,
    getSession: () => BrowserSessionEntry | undefined,
    isNativePage: boolean,
  ): void {
    contents.on("before-input-event", (event, input) => {
      if (input.type !== "keyDown" || options.isKeybindingRecording?.()) return;
      if (
        isNativePage &&
        (options.isMac ? input.meta : input.control) &&
        !input.alt &&
        ["+", "=", "-", "_", "0"].includes(input.key)
      ) {
        const session = getSession();
        const entry = session?.tabs.get(session.activeTabId);
        if (entry) markUserZoomOverride(entry);
      }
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
        markPersonLoad(session.viewId);
        activeEntry(session).driver().nav("reload");
        return;
      }
      if (action === "back" || action === "forward") {
        markPersonLoad(session.viewId);
        invokeNav(session.viewId, action, true);
        return;
      }
      if (action === "new-tab" && session.newTabsInCloud) {
        const shell = shellContents(options);
        shell.focus();
        shell.send("browser:newTab", session.viewId);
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
    creation?: "agent" | "show" | "background",
    nativeSignal?: AbortSignal,
  ): AgentBrowserTargetProvider {
    const target = (entry: BrowserEntry): AgentBrowserTarget => {
      const wc = entry.view.webContents;
      const bounds = entry.view.getBounds?.();
      const zoom = typeof wc.getZoomFactor === "function" ? wc.getZoomFactor() : 1;
      const safeZoom = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
      const viewportSize =
        bounds && bounds.width > 0 && bounds.height > 0
          ? {
              width: Math.max(1, Math.round(bounds.width / safeZoom)),
              height: Math.max(1, Math.round(bounds.height / safeZoom)),
            }
          : null;
      return {
        id: entry.tabId,
        url: wc.getURL() || "about:blank",
        title: wc.getTitle(),
        viewportSize,
        debugger: entry.agentDebugger ?? wc.debugger,
      };
    };
    return {
      // The agent's own browser is not local automation's to drive.
      listTargets: () =>
        [...session.tabs.values()]
          .filter((entry) => entry.agentTab === undefined && !entry.view.webContents.isDestroyed?.())
          .map(target),
      withScreenshotTarget: async (id, expected, signal, capture) => {
        throwIfAborted(signal);
        const entry = session.tabs.get(id);
        if (!entry || entry.agentTab !== undefined || (entry.agentDebugger ?? entry.view.webContents.debugger) !== expected)
          throw browserError("BROWSER_TARGET_MISMATCH", "Screenshot target changed");
        if (drawsInPanel(session, entry) || entry.stopKeepalive || session.live?.tabId === id)
          return capture();
        const debug = entry.view.webContents.debugger;
        if (!debug)
          throw browserError("SCREENSHOT_UNAVAILABLE", "Parked tab debugger is unavailable");
        if (!debug.isAttached()) {
          await ensureDebugger(entry).catch(() => undefined);
          throwIfAborted(signal);
          if (session.tabs.get(id) !== entry || (entry.agentDebugger ?? entry.view.webContents.debugger) !== expected ||
              entry.view.webContents.isDestroyed?.())
            throw browserError("BROWSER_TARGET_MISMATCH", "Screenshot target closed");
          if (!debug.isAttached())
            throw browserError("SCREENSHOT_UNAVAILABLE", "Parked tab debugger is unavailable");
        }

        // Draw only outside the window. Never activate the view, emulate focus,
        // move it under the translucent shell or interrupt the selected tab.
        let ready!: () => void;
        const frame = new Promise<void>((resolve) => { ready = resolve; });
        const listener = (_event: unknown, method: string) => {
          if (method === "Page.screencastFrame") ready();
        };
        debug.on("message", listener);
        let timer: NodeJS.Timeout | undefined;
        try {
          applyBrowserViewBounds(entry.view, OFFSCREEN_BOUNDS, true);
          reconcileTabZoom(session, entry, { parked: true });
          startKeepalive(entry, { ...AGENT_KEEPALIVE_SCREENCAST, everyNthFrame: 1 });
          await abortableBrowserResult(Promise.race([frame, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(browserError("SCREENSHOT_UNAVAILABLE",
              "Parked tab did not produce an offscreen frame")), 1500);
          })]), signal);
          throwIfAborted(signal);
          if (session.tabs.get(id) !== entry || (entry.agentDebugger ?? entry.view.webContents.debugger) !== expected ||
              entry.view.webContents.isDestroyed?.())
            throw browserError("BROWSER_TARGET_MISMATCH", "Screenshot target closed");
          return await capture();
        } finally {
          clearTimeout(timer);
          debug.removeListener("message", listener);
          if (session.tabs.get(id) === entry && !isTabOnScreen(session, entry) &&
              session.live?.tabId !== id) {
            if (session.agentTargetTabId !== id) {
              releaseAgentTab(entry);
              applyBrowserViewBounds(entry.view, OFFSCREEN_BOUNDS, false);
            } else {
              const stop = entry.stopKeepalive as (() => void) | undefined;
              if (stop) {
                stop();
                startKeepalive(entry);
              }
            }
          }
        }
      },
      createTarget: async (url, runSignal) => {
        // The agent's own `tab new` opens behind the person's tab (unless
        // explicitly asked to show it, or no tab is open) and becomes the
        // agent's; the person's "+" opens in front.
        const forAgent = creation !== undefined;
        const activate = creation === "show" || !forAgent || !session.tabs.has(session.activeTabId);
        const entry = await openTab(
          session,
          url === "about:blank" ? undefined : url,
          activate,
          "opened",
          false,
          false,
          forAgent,
          runSignal,
          creation === "background",
          nativeSignal,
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

  // A person's DevTools request (menu, shortcut, panel control). Counts for
  // usage when it actually opens DevTools; agent requests use devtoolsAction.
  const personDevtoolsAction = async (
    session: BrowserSessionEntry,
    operation: InternalBrowserDevToolsOperation,
    placement?: BrowserDevToolsPlacement,
  ): Promise<BrowserDevToolsState> => {
    const wasOpen = Boolean(session.devtools) || agentDevToolsOpenFor(session.tabs.get(session.activeTabId));
    const state = await devtoolsAction(session, operation, placement);
    if (!wasOpen && state.open)
      shellWebContents.send("browser:usage", "devtools_open");
    return state;
  };

  const devtoolsAction = async (
    session: BrowserSessionEntry,
    operation: InternalBrowserDevToolsOperation,
    placement?: BrowserDevToolsPlacement,
  ): Promise<BrowserDevToolsState> => {
    assertProfileStable(session);
    // An agent tab's page gets DevTools in a window of its own.
    if (operation === "close" && session.tabs.size) closeAgentDevTools(activeEntry(session));
    if ((operation === "open" || operation === "toggle") && options.agentDevTools && session.tabs.size) {
      const entry = activeEntry(session);
      // A cloud agent tab never gets the viewer's own DevTools, even while
      // its page is not known yet, its viewer is stale, or no window can open.
      if (agentDevToolsOpenFor(entry) || isCloudAgentTab(session, entry)) {
        if (session.devtools) destroyDevTools(session);
        const opened = agentDevToolsOpenFor(entry) ? agentDevToolsOpened.get(entry) : undefined;
        if (opened && operation === "toggle") {
          closeAgentDevTools(entry);
        } else if (opened) {
          options.agentDevTools.open(opened.viewerUrl, opened.page, entry.state.title);
        } else {
          const viewerUrl = entry.view.webContents.getURL();
          const page = entry.agentTab;
          if (page && options.agentDevTools.open(viewerUrl, page, entry.state.title))
            agentDevToolsOpened.set(entry, { viewerUrl, page });
        }
        return pushDevToolsState(session);
      }
    }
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
    if (!session.visible) {
      if (session.live) {
        reconcileTabZoom(session, entry);
        // A never-shown hidden WebContentsView has no compositor surface:
        // screencast emits nothing and captureScreenshot can wait forever.
        // Show the native view before moving it so Chromium updates its bounds,
        // but keep it completely outside the window while mobile is watching.
        entry.view.setVisible?.(true);
        const parkingBounds = applyBrowserViewBounds(entry.view, OFFSCREEN_BOUNDS);
        const parked = entry.view.getBounds?.();
        if (parked && (parked.x !== parkingBounds.x || parked.y !== parkingBounds.y ||
          parked.width !== parkingBounds.width || parked.height !== parkingBounds.height)) {
          entry.view.setVisible?.(false);
          session.live.sink.error("BROWSER_CAPTURE_UNAVAILABLE", "Browser capture could not be parked outside the desktop window");
        }
      } else if (isAgentsDrawnTab(session, entry) && session.agentBrowserCommands > 0) {
        // The panel closing must not stop the agent's tab drawing mid-command.
        parkAgentTabDrawing(session, entry);
      } else {
        reconcileTabZoom(session, entry);
        applyBrowserViewBounds(entry.view, OFFSCREEN_BOUNDS, false);
      }
      return;
    }
    // Keep the initialized blank target available to automation, but let the
    // renderer show AO's empty-page UI instead of Chromium's white about:blank.
    // A destroyed WebContents (page called window.close()) leaves the view's
    // `webContents` undefined until the "destroyed" handler drops the tab.
    const currentURL = entry.view.webContents?.getURL();
    if (!currentURL || (currentURL === "about:blank" && !entry.blankPopup)) {
      reconcileTabZoom(session, entry);
      hideEmptyPage(session, entry);
      applyBrowserViewBounds(entry.view, session.bounds);
      return;
    }
    const drawn = session.bounds.width > 0 && session.bounds.height > 0;
    reconcileTabZoom(session, entry);
    applyBrowserViewBounds(entry.view, session.bounds, drawn);
    if (drawn) {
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

  // A hidden panel's composer cannot be seen, so its dictation finishes, as
  // leaving the app does. Re-layouts hide and re-show the view within a frame
  // or two (a slot handoff, the 280ms settle re-measure), so only a hide that
  // lasts ends it.
  const ANNOTATION_DICTATION_HIDE_GRACE_MS = 500;
  const dictationHideTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const stopDictationIfStillHidden = (viewId: string): void => {
    if (dictationHideTimers.has(viewId)) return;
    dictationHideTimers.set(viewId, setTimeout(() => {
      dictationHideTimers.delete(viewId);
      const session = entries.get(viewId);
      if (!session || session.visible || !session.tabs.size) return;
      const entry = activeEntry(session);
      if (entry.annotationEnabled && entry.annotationDictation)
        entry.view.webContents.send("browser:annotation:stopDictation");
    }, ANNOTATION_DICTATION_HIDE_GRACE_MS));
  };

  const setBounds = (
    { viewId, revision, rect, visible }: BrowserBoundsInput,
    zoomFactor = 1,
  ): BrowserBoundsInput | undefined => {
    const session = entries.get(viewId);
    if (
      !session ||
      !Number.isSafeInteger(revision) ||
      revision <= session.layoutRevision
    )
      return;
    session.layoutRevision = revision;
    const effectiveZoomFactor =
      Number.isFinite(zoomFactor) && zoomFactor > 0 ? zoomFactor : 1;
    session.zoomFactor = effectiveZoomFactor;
    if (!visible) {
      const leftBounds = session.bounds;
      const front = session.tabs.get(session.activeTabId);
      const pageShows = Boolean(session.heldPage) ||
        [...session.tabs.values()].some((tab) => drawsInPanel(session, tab) && !isBlankBrowserEntry(tab));
      session.bounds = OFFSCREEN_BOUNDS;
      session.visible = false;
      session.drawing = undefined;
      const leave = (): void => {
        session.leaving = undefined;
        destroyHeldPage(session);
        const last = session.tabs.get(session.activeTabId);
        if (last) lingeringHolds.delete(last);
        parkLingeringTabs(session);
        if (session.profileSwitching || session.tabs.size === 0) return;
        for (const tab of session.tabs.values()) {
          reconcileTabZoom(session, tab);
        }
        applySessionBounds(session, activeEntry(session));
      };
      if (!session.leaving && !pageShows) leave();
      else if (!session.leaving) {
        if (front) lingeringHolds.set(front, {});
        const leaving: Promise<void> = settlesWithin(shellCovers(session, leftBounds, () => session.leaving === leaving), SHELL_COVER_WAIT_MS).then(() => {
          if (session.leaving === leaving && entries.get(viewId) === session) leave();
        });
        session.leaving = leaving;
      }
      syncBackgroundThrottling(session);
      // Hiding the native surface (blank tab, transient measure) must not drop
      // the browser shortcut target — the panel chrome is still the context.
      forgetNativeFocus(viewId);
      stopDictationIfStillHidden(viewId);
      return { viewId, revision, rect: session.bounds, visible: false };
    }
    clearTimeout(dictationHideTimers.get(viewId));
    dictationHideTimers.delete(viewId);
    // The renderer measures the slot in page-zoomed CSS pixels, while
    // WebContentsView bounds are window coordinates. Convert before clamping so
    // Cmd+/Cmd- page zoom does not detach the native view from its React slot.
    session.rendererBounds = { ...rect };
    session.bounds = clampBoundsToWindow(
      scaleBoundsForZoom(rect, effectiveZoomFactor),
      options.mainWindow.getContentBounds(),
    );
    const front = session.tabs.get(session.activeTabId);
    const neverLeft = Boolean(session.leaving && front && lingeringHolds.delete(front));
    const returning = !session.visible && !neverLeft;
    session.leaving = undefined;
    session.visible = true;
    if (session.heldPage) applyBrowserViewBounds(session.heldPage.view, session.bounds);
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
    if (!session.profileSwitching && session.tabs.size > 0) {
      const entry = activeEntry(session);
      applySessionBounds(session, entry);
      if (returning && !isBlankBrowserEntry(entry)) {
        const drawing = settlesWithin(pageDraws(entry), PAGE_DRAW_WAIT_MS).then(() => {
          if (session.drawing === drawing) session.drawing = undefined;
        });
        session.drawing = drawing;
      }
    }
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
      throw browserError("NAVIGATION_FAILED", "Unsupported browser URL");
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
    const owner = entries.get(entry.state.viewId);
    if (!isSameAnnotationPage(entry.view.webContents.getURL(), href)) {
      cancelAnnotation(options, entry, "navigation", owner?.activeTabId === entry.tabId);
    }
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
    const clearPending = () => {
      if (entry.pendingNavigation === pendingNavigation)
        entry.pendingNavigation = undefined;
    };
    const syncTabsIfCurrent = () => {
      const current = entries.get(entry.state.viewId);
      if (current && current.tabs.get(entry.tabId) === entry)
        pushTabsState(options, current);
    };
    syncTabsIfCurrent();
    announce(readNavState(entry));
    try {
      if (owner?.hostId) await options.routeBrowserPartition?.(owner.profilePartition, owner.hostId);
      if (entry.pendingNavigation !== pendingNavigation) {
        return readNavState(entry);
      }
      if (loadOptions) await entry.view.webContents.loadURL(href, loadOptions);
      else await entry.view.webContents.loadURL(href);
    } catch (err) {
      clearPending();
      syncTabsIfCurrent();
      if (!entry.view.webContents) throw new ExpectedIpcError("The browser tab closed while it was loading.", { cause: err });
      const { errorCode, code } = err as { errorCode?: number; code?: string };
      // ERR_ABORTED on the agent's tab: it moved on mid-load, not a failure.
      if (errorCode === -3 || (entry.openedByAgent && code === "ERR_ABORTED"))
        return announce(readNavState(entry));
      if (owner) hideEmptyPage(owner, entry);
      return announce({
        ...readNavState(entry),
        error: String((err as Error)?.message || "Unable to load page"),
      });
    } finally {
      clearPending();
    }
    const session = entries.get(entry.state.viewId);
    if (session?.activeTabId === entry.tabId)
      applySessionBounds(session, entry);
    syncTabsIfCurrent();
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
      entry.blankPopup = undefined;
      cancelAnnotation(options, entry, "navigation", entry === active);
      if (entry === active) {
        if (session.devtools) destroyDevTools(session);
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
      const contents = entry.view.webContents;
      const timedOut = Symbol("annotation-snapshot-timeout");
      const image = await Promise.race([
        // The picker's highlight stays on screen until the page draws without it.
        contents.executeJavaScript(TWO_FRAMES).catch(() => undefined).then(() => contents.capturePage()),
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

  const destroySession = (viewId: string, closeRuntime = true): void => {
    const session = entries.get(viewId);
    if (!session) return;
    if (session.agentIdleTimer) clearTimeout(session.agentIdleTimer);
    session.agentIdleTimer = undefined;
    control.close(session.sessionId);
    destroyHeldPage(session);
    // Every teardown path below, including a window that already closed.
    for (const entry of session.tabs.values()) clearSiteChallenge(entry);
		const live = session.live;
		live?.sink.error("BROWSER_SESSION_CLOSED", "The desktop browser session was closed");
		session.live = undefined;
		if (live?.screencast) void live.screencast.stop();
    const partitionToClear =
      session.profileId === null ? session.profilePartition : undefined;
    session.signals.entries.length = 0;
    unregisterBrowserSignalWatcher(session);
    if (options.mainWindow.isDestroyed?.()) session.devtools = undefined;
    else destroyDevTools(session);
    void trackReplDispose(replSessions.dispose(session.sessionId));
    if (closeRuntime) void options.agentBrowserRuntime?.closeSession(session.sessionId);
    options.credentialFiller?.forget(session.sessionId);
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
        closeAgentDevTools(entry);
        try {
          entry.view.webContents.close?.();
        } catch {
          // The tab may already have closed before the window teardown.
        }
      }
      if (partitionToClear) void clearTemporaryPartition(partitionToClear);
      return;
    }
    for (const entry of session.tabs.values()) {
      tabsByWebContentsId.delete(entry.view.webContents.id);
      disposeNetworkCapture(entry, "session-closed");
      destroyTabView(entry);
    }
    if (partitionToClear) void clearTemporaryPartition(partitionToClear);
  };

  const destroy = (viewId: string): void => destroySession(viewId, true);

  const releaseAnnotation = (entry: BrowserEntry, pageKey: string, reason: "closed" | "sent" | "discarded"): void => {
    const stored = entry.annotationSessions.get(pageKey);
    if (!stored) return;
    entry.annotationSessions.delete(pageKey);
    if (!shellWebContents.isDestroyed?.()) shellWebContents.send("browser:annotation:released", { id: stored.deliveryId, reason });
  };

  const destroyTabView = (entry: BrowserEntry): void => {
    opening.get(entry)?.abort();
    closeAgentDevTools(entry);
    clearTabFreezeTimer(entry);
    entry.lifecycleFrozen = false;
    clearSiteChallenge(entry);
    entry.stopKeepalive?.();
    applyBrowserViewBounds(entry.view, OFFSCREEN_BOUNDS, false);
    options.mainWindow.contentView.removeChildView?.(entry.view);
    if (entry.view.webContents?.debugger?.isAttached()) {
      entry.view.webContents.debugger.detach();
    }
    entry.view.webContents?.close?.();
  };

  const destroyHeldPage = (session: BrowserSessionEntry, entry = session.heldPage): void => {
    if (!entry || session.heldPage !== entry) return;
    session.heldPage = undefined;
    if (options.mainWindow.isDestroyed?.()) entry.view.webContents?.close?.();
    else destroyTabView(entry);
  };

  // A closed page stays drawn, silent and out of reach, until something else covers its spot.
  const holdClosedPage = (session: BrowserSessionEntry, entry: BrowserEntry): void => {
    destroyHeldPage(session);
    session.heldPage = entry;
    const contents = entry.view.webContents;
    contents.setAudioMuted?.(true);
    contents.on("before-mouse-event", (event) => event.preventDefault());
    contents.on("before-input-event", (event) => event.preventDefault());
    contents.on("focus", () => shellWebContents.focus());
    if (contents.isFocused?.()) shellWebContents.focus();
    // Dropped files skip the events above. Claimed, so tab freezing never detaches this.
    entry.debuggerClaimed = true;
    const debug = contents.debugger;
    try {
      if (!debug.isAttached()) debug.attach("1.3");
      void debug.sendCommand("Input.setIgnoreInputEvents", { ignore: true }).catch(() => undefined);
    } catch {
      // The page is closing, or its debugger is taken.
    }
  };

  // agentTab and viewer: an agent tab's binding and, until it is first shown,
  // its viewer (BrowserEntry). They are kept as is: its address says nothing
  // while its host is away.
  type SavedBrowserTab = { tabId: string; url?: string; agentTab?: string; viewer?: string };

  const disposeSessionTabs = (session: BrowserSessionEntry, keepDrawn?: BrowserEntry): void => {
    options.credentialFiller?.forget(session.sessionId);
    for (const entry of session.tabs.values()) {
      tabsByWebContentsId.delete(entry.view.webContents.id);
      disposeNetworkCapture(entry, "profile-switch");
      if (entry !== keepDrawn && !options.mainWindow.isDestroyed?.()) destroyTabView(entry);
    }
    session.tabs.clear();
    session.activeTabId = "";
    session.networkTabId = undefined;
    session.nativeActiveTabId = undefined;
    session.nativeFrameScoped = undefined;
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
      await replSessions.dispose(session.sessionId);
      await options.agentBrowserRuntime?.closeSession(session.sessionId);
      assertCurrentSession();
      await store.bindSession(session.sessionId, normalizedRequestedProfileId);
      bindingChanged = true;
      assertCurrentSession();

      unregisterBrowserSignalWatcher(session);
      const replaced = [...session.tabs.values()].find((entry) => isTabOnScreen(session, entry));
      disposeSessionTabs(session, replaced);
      if (replaced) holdClosedPage(session, replaced);
      didTearDown = true;
      session.profileId = normalizedRequestedProfileId;
      session.profilePartition = sessionBrowserPartition(normalizedRequestedProfileId, session.hostId);
      const rebuildableTabs = (tabs: SavedBrowserTab[]): SavedBrowserTab[] =>
        session.pendingAgentTabDetach
          ? tabs.filter((tab) => tab.agentTab === undefined)
          : tabs;
      const rebuilt = rebuildSessionTabs(
        session,
        rebuildableTabs(savedTabs),
        previousActiveTabId,
        previousNextTabNumber,
        assertCurrentSession,
      );
      const newPageDraws = async (): Promise<void> => {
        while (session.heldPage) {
          const front = session.tabs.get(session.activeTabId);
          if (front?.state.error) return;
          if (front && !isBlankBrowserEntry(front) && !front.navigatingUrl) return pageDraws(front);
          await new Promise((done) => setTimeout(done, 10));
        }
      };
      await settlesWithin(Promise.race([rebuilt, newPageDraws()]), PROFILE_SWITCH_HOLD_MS);
      if (replaced) destroyHeldPage(session, replaced);
      await rebuilt;
      registerBrowserSignalWatcher(session);
      pushTabsState(options, session);
      pushProfileState(session);
      pushDevToolsState(session);
      if (session.tabs.size) pushNavState(options, activeEntry(session));
      else shellContents(options).send("browser:navState", emptyNavState(session.viewId));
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
          const rollbackTabs = session.pendingAgentTabDetach
            ? savedTabs.filter((tab) => tab.agentTab === undefined)
            : savedTabs;
          await rebuildSessionTabs(
            session,
            rollbackTabs,
            previousActiveTabId,
            previousNextTabNumber,
            assertCurrentSession,
          );
          registerBrowserSignalWatcher(session);
          pushTabsState(options, session);
          pushProfileState(session);
          pushDevToolsState(session);
          if (session.tabs.size) pushNavState(options, activeEntry(session));
          else shellContents(options).send("browser:navState", emptyNavState(session.viewId));
        } catch (restoreError) {
          console.error("browser profile view rollback failed:", restoreError);
        }
      }
      throw error;
    } finally {
      session.profileSwitching = false;
      session.profileReplacing = false;
      session.profileSwitchTargetId = null;
      if (entries.get(viewId) === session && session.pendingAgentTabDetach) {
        session.pendingAgentTabDetach = false;
        detachAgentTabs(session);
      }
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

  const markPersonLoad = (viewId: string | undefined): void => {
    const session = viewId ? entries.get(viewId) : undefined;
    if (!session?.tabs.size) return;
    const entry = activeEntry(session);
    personActed(session, entry);
    personIntent((entry.navigationUsage ??= newNavigationUsage()));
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
    if (command === "stop") {
      entry.navigatingUrl = undefined;
      entry.pendingNavigation = undefined;
    }
    entry.driver().nav(command);
    if (command === "stop") pushTabsState(options, session);
    return pushNavState(options, entry);
  };

  // Annotate goes with the person to the tab they switch to, unless that tab
  // cannot be annotated: a blank or failed page, or an agent's.
  function followAnnotation(previous: BrowserEntry, next: BrowserEntry): void {
    if (previous.agentTab !== undefined || next.agentTab !== undefined) return;
    if (!previous.annotationEnabled && !next.annotationEnabled) return;
    if (!next.annotationEnabled && next.agentTab === undefined && !isBlankBrowserEntry(next) && !next.state.error) {
      next.annotationTheme = previous.annotationTheme;
      next.annotationDictation = previous.annotationDictation;
      setTabAnnotating(next, true);
    }
    if (!next.annotationEnabled)
      shellContents(options).send("browser:annotation:canceled", { viewId: next.state.viewId, reason: "disabled" });
    pushAnnotationState(options, next);
  }

  // Sending or leaving from one tab ends it in the others too. One with an
  // unsaved comment stays on, so the comment is still there on the way back.
  const leaveOtherTabs = (session: BrowserSessionEntry, entry: BrowserEntry): void => {
    for (const other of session.tabs.values()) {
      const draft = annotationSessionFor(other)?.draft;
      if (other === entry || !other.annotationEnabled || draft?.body.trim() || draft?.adjustments.length) continue;
      setTabAnnotating(other, false);
    }
  };

  const setAnnotationMode = (
    event: IpcMainInvokeEvent,
    input: BrowserAnnotationModeInput,
  ): void => {
    if (!isRendererOwned(event, input.viewId)) return;
    const browserSession = entries.get(input.viewId);
    if (!browserSession || !browserSession.tabs.size) return;
    assertProfileStable(browserSession);
    const active = activeEntry(browserSession);
    // An agent tab shows the agent's page as its viewer's picture: the
    // overlay asks the viewer what is under the pointer (remote mode), so
    // only a viewer that answers it can be annotated. An older one's picks
    // would land on its canvas.
    const remote = active.agentTab !== undefined;
    if (input.enabled && remote && !active.remote?.annotate) return;
    if (!input.enabled) {
      for (const entry of browserSession.tabs.values()) {
        if (entry !== active && !entry.annotationEnabled) continue;
        // Drop the open composer when leaving annotation mode. Keep saved
        // batch annotations/markers so they reappear on the next entry.
        delete annotationSessionFor(entry)?.draft;
        if (input.theme) entry.annotationTheme = input.theme;
        if (input.dictation !== undefined) entry.annotationDictation = input.dictation === true;
        setTabAnnotating(entry, false);
      }
      pushAnnotationState(options, active);
      return;
    }
    if (input.theme) active.annotationTheme = input.theme;
    if (input.dictation !== undefined) active.annotationDictation = input.dictation === true;
    active.annotationRun += 1;
    setTabAnnotating(active, true);
    pushAnnotationState(options, active);
    active.view.webContents.focus();
  };

  const updateAnnotationState = (
    event: IpcMainEvent,
    annotationSession: BrowserAnnotationSession | undefined,
  ): void => {
    const entry = tabsByWebContentsId.get(event.sender.id);
    if (!entry || !isValidAnnotationSession(annotationSession)) return;
    storeAnnotationSession(entry, annotationSession);
    void entry.picker?.sync();
    if (
      entries.get(entry.state.viewId)?.activeTabId === entry.tabId &&
      onAnnotatedPage(entry, annotationPageKey(entry, annotationSession.page.url))
    )
      pushAnnotationState(options, entry, annotationSession);
  };

  // An agent tab's viewer outlives the agent's pages, so a message about one
  // page can arrive when the tab already shows another.
  const onAnnotatedPage = (entry: BrowserEntry, pageKey: string): boolean =>
    entry.agentTab === undefined || annotationPageKey(entry) === pageKey;

  // A page answers late: annotating may have been turned on again since.
  const ownsAnnotationMode = (entry: BrowserEntry, payload: { run?: number } | undefined): boolean =>
    payload?.run === undefined || payload.run === entry.annotationRun;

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
    // A late batch must not replace, nor its delivery clear, what a newer run saved on its page.
    const savedSince =
      !ownsAnnotationMode(entry, payload) &&
      JSON.stringify(entry.annotationSessions.get(annotationPageKey(entry, payload.session.page.url))?.session) !== JSON.stringify(payload.session);
    const { pageKey, token: sessionToken } = savedSince
      ? { pageKey: annotationPageKey(entry, payload.session.page.url), token: randomUUID() }
      : storeAnnotationSession(entry, payload.session);
    const deliveryId = entry.annotationSessions.get(pageKey)?.deliveryId;
    await withBrowserOperation(browserSession, async () => {
      if (ownsAnnotationMode(entry, payload)) {
        entry.annotationEnabled = false;
        if (browserSession.activeTabId === entry.tabId) leaveOtherTabs(browserSession, entry);
        await entry.picker?.sync();
      }
      // Captured now, before returning: the preload only tears down the
      // highlight overlay after this handler resolves, so the frame we grab
      // here still has the selection ring(s) on it and not the prompt box
      // (the preload hides that synchronously before invoking).
      // Nothing says which of the agent's pages an agent tab's viewer last
      // painted, so its picture is left out.
      const snapshot = entry.agentTab === undefined ? await captureAnnotationSnapshot(entry) : undefined;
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
        deliveryId,
        session: payload.session,
        ...(snapshot ? { snapshot } : {}),
        ...(activeEntry(browserSession).annotationEnabled ? { annotating: true } : {}),
      };
      shellWebContents.send("browser:annotation:submitted", forwarded);
      const front = browserSession.tabs.get(browserSession.activeTabId);
      if (front?.annotationEnabled) pushAnnotationState(options, front);
    });
  };

  const forwardAnnotationCancel = (
    event: IpcMainEvent,
    payload: BrowserAnnotationPageCancelPayload | undefined,
  ): void => {
    const entry = tabsByWebContentsId.get(event.sender.id);
    const viewId = entry?.state.viewId;
    if (!viewId || !entry || !ownsAnnotationMode(entry, payload)) return;
    entry.annotationEnabled = false;
    void entry.picker?.sync();
    const browserSession = entries.get(viewId);
    if (browserSession?.activeTabId !== entry.tabId) return;
    leaveOtherTabs(browserSession, entry);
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
    releaseAnnotation(entry, annotationPageKey(entry), "discarded");
    void entry.picker?.sync();
    sendAnnotationMode(entry);
    if (entries.get(entry.state.viewId)?.activeTabId === entry.tabId) pushAnnotationState(options, entry);
  };

  const repointAnnotation = (event: IpcMainEvent): void =>
    tabsByWebContentsId.get(event.sender.id)?.picker?.repoint();

  const discardAnnotationFromPage = (event: IpcMainEvent, input?: { pageUrl?: unknown }): void => {
    const entry = tabsByWebContentsId.get(event.sender.id);
    if (!entry) return;
    if (entry.agentTab === undefined || typeof input?.pageUrl !== "string") return discardAnnotationSession(entry);
    // Only the page discarded there: this tab may show another by now, or its viewer know none yet.
    if (input.pageUrl && onAnnotatedPage(entry, annotationPageKey(entry, input.pageUrl))) return discardAnnotationSession(entry);
    releaseAnnotation(entry, annotationPageKey(entry, input.pageUrl), "discarded");
    if (entries.get(entry.state.viewId)?.activeTabId === entry.tabId) pushAnnotationState(options, entry);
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
    if (input.success) releaseAnnotation(entry, input.pageKey, "sent");
    // Annotating started again meanwhile: only the batch that was sent goes, not the mode.
    if (entry.annotationEnabled && (!input.success || !onAnnotatedPage(entry, input.pageKey))) return;
    void entry.picker?.sync();
    const active = activeEntry(browserSession) === entry;
    // The page keeps its own copy of the batch and only drops it when handed
    // a replacement, so a sent batch is replaced even on a background tab.
    if (!active && !input.success) return;
    const pageSession = input.success
      ? createBrowserAnnotationSession(stored.session.page.url, stored.session.page.title)
      : annotationSessionFor(entry);
    sendAnnotationMode(entry, pageSession);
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
    if (entry.agentTab === undefined || (input.action !== "submit" && input.action !== "discard-all")) {
      entry.view.webContents.send("browser:annotation:action", input.action);
      return;
    }
    // The toolbar, this process and the overlay each learn of the agent's next page in their own time.
    const pageKey = annotationPageKey(entry);
    if (input.tabId !== entry.tabId || input.pageKey !== pageKey || entry.annotationPage !== pageKey) return;
    entry.view.webContents.send("browser:annotation:action", input.action, { pageUrl: pageKey });
  };

  const replSessions = createReplSessionManager({
    options,
    agentBrowserTargets,
    keepAgentTabPainted,
    reconcileZoom: reconcileTabZoom,
    setExplicitViewport: setTabExplicitViewport,
    closeBlankPlaceholder: (session, tabId, showTabId) => {
      if (!session.tabs.has(tabId) || tabId === showTabId) return;
      closeTab(session, tabId, showTabId, false);
    },
    onAgentActivityTabChange: (session, tabId) =>
      updateAgentBrowserActivityTab(session, tabId),
    isAgentInTurn: inTurn,
  });

  registerBrowserIpcHandlers({
    options,
    entries,
    ipcDisposers,
    shellWebContents,
    historyFaviconCache,
    ensureSessionReady,
    pushDevToolsState,
    pushProfileState,
    isRendererOwned,
    setBounds,
    oncePlaced,
    // A person's own loads are marked first, so usage counts never give
    // them to an agent command that happens to be running.
    navigate: (input: BrowserNavigateInput) => {
      if (!input?.preview) markPersonLoad(input?.viewId);
      return navigate(input);
    },
    clear,
    invokeNav: (viewId: string, command: TabNavCommand, cancelForNavigation?: boolean, reapplyBounds?: boolean) => {
      if (command !== "stop") markPersonLoad(viewId);
      return invokeNav(viewId, command, cancelForNavigation, reapplyBounds);
    },
    assertProfileStable,
    resetFindState,
    publicFindState,
    pushFindState,
    focusLocation,
    activateTab,
    closeUserTab,
    detachAgentTabs,
    setLastUsedViewId: (viewId) => {
      lastUsedViewId = viewId;
    },
    forgetBrowserShortcutTarget,
    withBrowserOperation,
    devtoolsAction: personDevtoolsAction,
    openAgentTab,
    openPersonAgentPage,
    navigateEntry,
    openUserTab,
    setAnnotationMode,
    destroy,
    forwardAnnotationSubmit,
    captureAnnotation,
    completeAnnotation,
    discardAnnotationFromShell,
    forwardAnnotationAction,
    forwardAnnotationCancel,
    updateAnnotationState,
    repointAnnotation,
    discardAnnotationFromPage,
    giveBack: (session, holdId) => control.giveBack(session.sessionId, holdId),
    setAgentTurns,
    pushEntryActivity: (session) => {
      if (control.hold(session.sessionId)) emitAgentBrowserActivity(session, "person-control");
      else if (session.agentBrowserCommands > 0 || (inTurn(session.sessionId) && session.turnTabId && session.tabs.has(session.turnTabId)))
        emitAgentBrowserActivity(session, "entered");
    },
  });

	// CSS-pixel size the streamed page is laid out at. Remote pointer and wheel
	// input is mapped against this, so it must match what the capture shows.
	function liveViewport(session: BrowserSessionEntry): { width: number; height: number } {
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
	function syncLiveViewport(session: BrowserSessionEntry, entry: BrowserEntry): void {
		const size = session.live && !session.visible ? liveViewport(session) : undefined;
		const key = size ? `${size.width}x${size.height}` : undefined;
		if (liveViewportOverrides.get(entry) === key) return;
		const debug = entry.view.webContents.debugger;
		if (!debug?.isAttached()) {
			if (!key) liveViewportOverrides.delete(entry);
			return;
		}
		if (key) liveViewportOverrides.set(entry, key);
		else liveViewportOverrides.delete(entry);
		const pending = size
			? debug.sendCommand("Emulation.setDeviceMetricsOverride", { ...size, deviceScaleFactor: 0, mobile: false })
			: debug.sendCommand("Emulation.clearDeviceMetricsOverride");
		void Promise.resolve(pending).catch(() => {
			if (liveViewportOverrides.get(entry) === key) liveViewportOverrides.delete(entry);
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
		if (session.live && session.live.lastStateKey !== key) {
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
				if (session.tabs.get(entry.tabId) !== entry) return;
				live.sink.frame(frame);
				emitLiveState(session);
			},
			(code, message) => live.sink.error(code, message),
			() => liveViewport(session),
			() => !session.visible || options.mainWindow.isMinimized?.() === true || options.mainWindow.isVisible?.() === false,
		);
		live.screencast = cast;
		live.tabId = entry.tabId;
		reconcileTabZoom(session, entry);
		await cast.start();
		if (session.live !== live || live.screencast !== cast) {
			await cast.stop();
			return;
		}
		emitLiveState(session);
	}

	async function startLiveStream(sessionId: string, streamId: number, sink: BrowserLiveSink): Promise<BrowserLiveState> {
		if (!Number.isSafeInteger(streamId) || streamId <= 0) throw browserError("INVALID_ARGUMENT", "streamId is invalid");
		const disconnects = liveDisconnects;
		const session = await ensureSessionReady(sessionId);
		if (liveDisconnects !== disconnects) {
			throw browserError("BROWSER_STREAM_DISCONNECTED", "The live link disconnected before the stream started");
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
		if (!session.live) return undefined;
		const live = session.live;
		const previousLiveTab = live.tabId ? session.tabs.get(live.tabId) : undefined;
		session.live = undefined;
		live.tabId = undefined;
		const screencast = live.screencast;
		live.screencast = undefined;
		syncBackgroundThrottling(session);
		if (previousLiveTab) reconcileTabZoom(session, previousLiveTab);
		if (!session.visible && session.tabs.size > 0) applySessionBounds(session, activeEntry(session));
		return screencast?.stop();
	}

	async function stopLiveStream(sessionId: string, streamId: number): Promise<void> {
		const viewId = viewIdsBySessionId.get(sessionId);
		const session = viewId ? entries.get(viewId) : undefined;
		if (!session || session.live?.streamId !== streamId) return;
		await detachLiveStream(session);
	}

	function stopAllLiveStreams(): Promise<void> {
		liveDisconnects += 1;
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
		if (!session.live) throw browserError("BROWSER_REMOTE_NOT_VIEWED", "Remote browser stream is not active");
		if (session.agentBrowserCommands > 0 || session.profileSwitching) {
			throw browserError("BROWSER_REMOTE_READ_ONLY", "Browser control is temporarily read-only while the agent is active");
		}
		// Scrolling has no target to fight over, so a phone can always scroll the
		// page it is watching. Everything else yields to an active desktop user.
		if (
			!scrollOnly &&
			session.visible &&
			options.mainWindow.isFocused?.() !== false &&
			options.mainWindow.isMinimized?.() !== true &&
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
			if (!session.live || !session.livePreviewPending || !isBlankBrowserEntry(entry) || entry.pendingNavigation) return;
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

  // A window may close or reopen without a toolbar action.
  const stopAgentDevToolsChanges = options.agentDevTools?.onStateChange(() => {
    if (shellWebContents.isDestroyed?.()) return;
    for (const session of entries.values()) pushDevToolsState(session);
  });

  return {
    execute: gateAgentCommands(createAgentCommandExecutor({
      options,
      replSessions,
      sessionTeardowns,
      viewIdsBySessionId,
      getSession: (viewId) => entries.get(viewId),
      destroySession,
      teardownRetainedSession,
      resolveProjectTemporary,
      agentProfileResult,
      ensureSessionReady,
      setAgentBrowserActivity,
      updateAgentBrowserActivityTab,
      openUserTab,
      openTab,
      activateTab,
      queueNativeOperation,
      ensureNativeActiveTab,
      keepAgentTabPainted,
      agentBrowserTargets,
      devtoolsAction,
      captureScreenshotFallback,
      syncBackgroundThrottling,
    }), {
      control,
      pageUrl: (sessionId) => {
        const session = sessionById(sessionId);
        const entry = session && liveAgentTargetTab(session);
        return entry ? browserPageURL(entry.view.webContents.getURL()) : "";
      },
      tabUrls: (sessionId, tabIds) => {
        const session = sessionById(sessionId);
        return tabIds.flatMap((tabId) => {
          const contents = session?.tabs.get(tabId)?.view.webContents;
          return contents && !contents.isDestroyed?.() ? [browserPageURL(contents.getURL())] : [];
        });
      },
      maxWaitMs: PERSON_CONTROL_WAIT_MS,
    }),
    dispose: () => {
      if (disposePromise) return disposePromise;
      disposePromise = (async () => {
        ipcDisposers.splice(0).forEach((dispose) => dispose());
        options.browserDownloadManager?.dispose();
        for (const viewId of [...entries.keys()]) {
          destroy(viewId);
        }
        if (replSessions.hasSessions()) await replSessions.disposeAll();
        while (pendingReplDisposes.size > 0) {
          await Promise.all([...pendingReplDisposes]);
        }
        stopAgentDevToolsChanges?.();
        options.agentDevTools?.closeAll();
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
      personIntent((entry.navigationUsage ??= newNavigationUsage()));
      entry.driver().nav("reload");
      return true;
    },
    // A person's load that the app menu dispatches itself (Reload).
    markPersonLoad: (contents) => {
      const entry = tabsByWebContentsId.get(contents.id);
      if (entry) personIntent((entry.navigationUsage ??= newNavigationUsage()));
    },
    toggleDevToolsForLastFocused: async () => {
      if (lastFocusedViewId === null) return null;
      const session = entries.get(lastFocusedViewId);
      if (!session) return null;
      return withBrowserOperation(session, () =>
        personDevtoolsAction(session, "toggle"),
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
    isAnnotationDictationSender: (contents) => {
      const entry = tabsByWebContentsId.get(contents.id);
      if (!entry?.annotationEnabled || !entry.annotationDictation) return false;
      // Only the tab on screen, in a panel on screen, whose composer the user
      // can see and finish.
      const viewId = viewIdsBySessionId.get(entry.sessionId);
      const session = viewId ? entries.get(viewId) : undefined;
      return Boolean(session?.visible) && session?.activeTabId === entry.tabId;
    },
    hasVisiblePanel: () =>
      [...entries.values()].some((session) => session.visible && session.tabs.size > 0),
  };
}
