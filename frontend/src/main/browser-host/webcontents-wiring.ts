import type { WebContents } from "electron";
import { parseSharedArtifactLink } from "../../../../packages/shared/artifacts/shared-artifact-link";
import { isProjectDeepLink, isSessionDeepLink } from "../../shared/deep-links";
import { classifySessionDeepLink } from "../session-deep-link";
import {
  type BrowserEntry,
  type BrowserPopupOptions,
  type BrowserSessionEntry,
  type BrowserViewHostOptions,
  type BrowserWebContents,
} from "./types";
import {
  agentTargetId,
  browserError,
  isAllowedBrowserURL,
  pushNavState,
  readNavState,
  shellContents,
} from "./utils";
import { clearStaleFavicon } from "./favicons";
import {
  annotationSessionFor,
  cancelAnnotation,
  isSameAnnotationPage,
  pushAnnotationState,
} from "./annotations";
import { ensureDebugger, handleNetworkDebuggerEvent } from "./network-capture";

export const loadEntryReady = (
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


export function assertPanelPainted(session: BrowserSessionEntry): void {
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
export async function emulateAgentFocus(entry: BrowserEntry): Promise<void> {
  if (entry.focusEmulation) return;
  const debug = entry.view.webContents.debugger;
  if (!debug?.isAttached()) return;
  // Agent actions are queued, but detach or release can happen mid-command.
  const attempt = Symbol();
  entry.focusEmulation = attempt;
  try {
    await debug.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  } catch {
    if (entry.focusEmulation === attempt) entry.focusEmulation = undefined;
    // The page still works without it; only focus-sensitive sites differ.
  }
}


function resolveBrowserSessionDeepLink(url: string): string | null {
  if (isSessionDeepLink(url) || isProjectDeepLink(url)) return url;
  const verdict = classifySessionDeepLink(url);
  return verdict.ok ? verdict.url : null;
}

export function hardenWebContents(
  contents: BrowserWebContents,
  options: BrowserViewHostOptions,
  entry: BrowserEntry,
  isCurrent: () => boolean,
  openSessionLink: (url: string) => void,
  openArtifactLink: (url: string) => void,
  popupWebPreferences: Electron.WebPreferences,
  createPopup: (
    windowOptions: BrowserPopupOptions,
    details: Electron.HandlerDetails,
  ) => WebContents,
): void {
  contents.setWindowOpenHandler((details) => {
    const { url } = details;
    if (!isCurrent()) {
      return { action: "deny" };
    }
    const sessionLink = resolveBrowserSessionDeepLink(url);
    if (sessionLink) {
      openSessionLink(sessionLink);
      return { action: "deny" };
    }
    if (url !== "about:blank" && !isAllowedBrowserURL(url, options.rendererOrigin)) {
      return { action: "deny" };
    }
    return {
      action: "allow",
      overrideBrowserWindowOptions: { webPreferences: popupWebPreferences },
      createWindow: (windowOptions) => createPopup(windowOptions, details),
    };
  });
  const isBenignAuxiliaryRedirectURL = (url: string): boolean => {
    const trimmed = url.trim();
    const lower = trimmed.toLowerCase();
    if (
      lower === "about:blank" ||
      lower.startsWith("about:blank?") ||
      lower.startsWith("about:blank#")
    ) {
      return true;
    }
    if (lower.startsWith("blob:")) {
      if (options.rendererOrigin) {
        try {
          const inner = new URL(trimmed.slice("blob:".length));
          if (inner.origin === options.rendererOrigin) return false;
        } catch {
          // Opaque blob origins (e.g. blob:null/...) are safe auxiliary redirects.
        }
      }
      return true;
    }
    return false;
  };
  const blockUnsafeNavigation = (
    event: Electron.Event<Electron.WebContentsWillNavigateEventParams>,
    url: string,
    _isInPlace?: boolean,
    isMainFrame?: boolean,
  ) => {
    const targetUrl = typeof url === "string" && url.length > 0 ? url : event.url;
    const mainFrame =
      typeof isMainFrame === "boolean"
        ? isMainFrame
        : typeof event.isMainFrame === "boolean"
          ? event.isMainFrame
          : true;
    if (!isAllowedBrowserURL(targetUrl, options.rendererOrigin)) {
      event.preventDefault();
      if (!isCurrent()) return;
      const sessionLink = resolveBrowserSessionDeepLink(targetUrl);
      if (sessionLink) {
        openSessionLink(sessionLink);
        return;
      }
      if (parseSharedArtifactLink(targetUrl, options.artifactViewerOrigins)) {
        openArtifactLink(targetUrl);
        return;
      }
      if (!mainFrame) return;
      entry.state = { ...entry.state, error: "Unsupported browser URL" };
      shellContents(options).send("browser:navState", entry.state);
      return;
    }
    if (mainFrame && !isSameAnnotationPage(contents.getURL(), targetUrl)) {
      cancelAnnotation(options, entry, "navigation");
    }
  };
  const blockUnsafeRedirect = (
    event: Electron.Event<Electron.WebContentsWillRedirectEventParams>,
    url: string,
    _isInPlace?: boolean,
    isMainFrame?: boolean,
  ) => {
    const targetUrl = typeof url === "string" && url.length > 0 ? url : event.url;
    const mainFrame =
      typeof isMainFrame === "boolean"
        ? isMainFrame
        : typeof event.isMainFrame === "boolean"
          ? event.isMainFrame
          : true;
    if (!isAllowedBrowserURL(targetUrl, options.rendererOrigin)) {
      if ((!mainFrame || entry.isPopup === true) && isBenignAuxiliaryRedirectURL(targetUrl)) {
        return;
      }
      event.preventDefault();
      if (!isCurrent()) return;
      const sessionLink = resolveBrowserSessionDeepLink(targetUrl);
      if (sessionLink) {
        openSessionLink(sessionLink);
        return;
      }
      if (!mainFrame) return;
      entry.state = { ...entry.state, error: "Unsupported browser URL" };
      shellContents(options).send("browser:navState", entry.state);
      return;
    }
    if (mainFrame && !isSameAnnotationPage(contents.getURL(), targetUrl)) {
      cancelAnnotation(options, entry, "navigation");
    }
  };
  contents.on("will-navigate", blockUnsafeNavigation);
  contents.on("will-redirect", blockUnsafeRedirect);
}

export function wireNavEvents(
  contents: BrowserWebContents,
  options: BrowserViewHostOptions,
  entry: BrowserEntry,
  isActive: () => boolean,
  syncActiveBounds: () => void,
  syncTabs: () => void,
  recordHistory: (url: string, title: string, incrementVisit: boolean) => void,
  resetFind: () => void,
  hideFailedPage: () => void,
  refusedByViewOnlyHost: (url: string) => Promise<boolean>,
): void {
  const update = () => {
    syncTabs();
    if (isActive()) pushNavState(options, entry);
  };
  contents.on("did-start-navigation", (event, legacyUrl, legacyInPlace, legacyMainFrame) => {
    if (entry.agentTab !== undefined) return;
    const details = event as unknown as {
      url?: string;
      isInPlace?: boolean;
      isMainFrame?: boolean;
    };
    const isMainFrame = details.isMainFrame ?? legacyMainFrame;
    const isInPlace = details.isInPlace ?? legacyInPlace;
    const url = details.url ?? legacyUrl;
    if (isMainFrame === false || isInPlace) return;
    if (typeof url === "string" && url && url !== "about:blank" && isAllowedBrowserURL(url, options.rendererOrigin)) {
      entry.navigatingUrl = url;
      update();
    }
  });
  contents.on("did-navigate", (_event, url) => {
    entry.loadFailure = undefined;
    resetFind();
    entry.navigatingUrl = undefined;
    if (entry.pendingNavigation?.adopted) entry.pendingNavigation = undefined;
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
    entry.navigatingUrl = undefined;
    if (entry.pendingNavigation?.adopted) entry.pendingNavigation = undefined;
    const annotationSession = annotationSessionFor(entry);
    contents.send("browser:annotation:setMode", {
      enabled: entry.annotationEnabled,
      ...(annotationSession ? { session: annotationSession } : {}),
      ...(entry.annotationTheme ? { theme: entry.annotationTheme } : {}),
      ...(entry.annotationDictation ? { dictation: true } : {}),
    });
    if (entry.annotationEnabled) contents.focus();
    pushAnnotationState(options, entry, annotationSession);
    recordHistory(contents.getURL(), contents.getTitle(), false);
    update();
  });
  contents.on(
    "did-fail-load",
    (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (errorCode === -3) {
        if (isMainFrame !== false) {
          let changed = false;
          if (entry.navigatingUrl && (!validatedURL || entry.navigatingUrl === validatedURL)) {
            entry.navigatingUrl = undefined;
            changed = true;
          }
          if (entry.pendingNavigation?.adopted && (!validatedURL || entry.pendingNavigation.url === validatedURL)) {
            entry.pendingNavigation = undefined;
            changed = true;
          }
          if (changed) update();
        }
        return;
      }
      // A page can contain third-party images, frames, or scripts that fail
      // independently. Only a main-frame failure means the browser page itself
      // should be replaced with AO's error state.
      if (isMainFrame === false) return;
      entry.navigatingUrl = undefined;
      if (entry.pendingNavigation?.adopted) entry.pendingNavigation = undefined;
      cancelAnnotation(options, entry, "navigation");
      if (isActive()) hideFailedPage();
      const failure = { error: String(errorDescription || "Unable to load page") };
      entry.loadFailure = failure;
      syncTabs();
      entry.state = readNavState(entry);
      if (isActive())
        shellContents(options).send("browser:navState", entry.state);
      void refusedByViewOnlyHost(validatedURL).then((refused) => {
        if (!refused || entry.loadFailure !== failure) return;
        entry.loadFailure = { ...failure, hostViewOnly: true };
        update();
      });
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

export function runInRemoteViewer(entry: BrowserEntry, call: string): Promise<unknown> {
  return entry.view.webContents
    .executeJavaScript(`window.__rbHost && window.__rbHost.${call}`)
    .catch(() => undefined);
}

// Whether an agent tab's viewer page runs. One that failed to load (Chromium's
// error page, or the proxy's 404 while its host was away) keeps the viewer's
// address but has no script: nothing drives the agent's page through it, and
// no socket comes back by itself.
export function viewerRuns(entry: BrowserEntry): Promise<boolean> {
  return entry.view.webContents
    .executeJavaScript("typeof window.__rbHost === 'object'")
    .then((runs) => runs === true, () => false);
}


export function wireAutomationEvents(
  contents: BrowserWebContents,
  entry: BrowserEntry,
): void {
  contents.debugger?.on("detach", () => {
    entry.focusEmulation = undefined;
  });
  contents.debugger?.on("message", (_event, method, params) => {
    handleNetworkDebuggerEvent(
      entry,
      method,
      params as Record<string, unknown>,
    );
  });
}

/** The vault's identity for the document a tab shows: `<tab>:<document>`. */
export function vaultDocumentKey(entry: BrowserEntry): string {
  return `${entry.tabId}:${entry.documentGeneration}`;
}

/** CDP for the vault's in-page checks on this tab. */
export function vaultCdp(entry: BrowserEntry): { sendCommand(method: string, params?: Record<string, unknown>): Promise<unknown> } {
  return {
    sendCommand: async (method, params) => {
      await ensureDebugger(entry);
      return entry.view.webContents.debugger.sendCommand(method, params);
    },
  };
}


export async function unhighlightEntry(entry: BrowserEntry): Promise<unknown> {
  await ensureDebugger(entry);
  await entry.view.webContents.debugger.sendCommand("Overlay.enable");
  await entry.view.webContents.debugger.sendCommand("Overlay.hideHighlight");
  return { url: entry.view.webContents.getURL() };
}

