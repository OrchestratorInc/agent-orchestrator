import { createHash, randomUUID } from "node:crypto";
import type { WebContents } from "electron";
import {
  sanitizeBrowserTitle,
  sanitizeBrowserURL,
  sanitizeURLsInText,
} from "../../shared/browser-sanitize";
import {
  browserProfilePartition,
  type BrowserProfileId,
} from "../../shared/browser-profiles";
import { isLoopbackHost } from "../../shared/browser-site-block";
import type {
  AppShortcutId,
  ShortcutChord,
} from "../../shared/shortcuts";
import {
  ALLOWED_PROTOCOLS,
  DEFAULT_NETWORK_CAPTURE_SECONDS,
  MAX_EXTERNAL_TEXT_BYTES,
  MAX_NETWORK_CAPTURE_SECONDS,
  REMOTE_PREVIEW_URL,
  TEMPORARY_BROWSER_PARTITION_PREFIX,
  UNTRUSTED_BEGIN,
  UNTRUSTED_END,
  type BrowserDevToolsState,
  type BrowserEntry,
  type BrowserLogEntry,
  type BrowserNavState,
  type BrowserRect,
  type BrowserSessionEntry,
  type BrowserShortcutAction,
  type BrowserShortcutInput,
  type BrowserTabState,
  type BrowserTabsState,
  type BrowserViewHostOptions,
  type SnapshotDelta,
} from "./types";

export const ENGINE_VERSION = process.env.AO_BROWSER_ENGINE_VERSION || undefined;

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

export function canWriteBrowserClipboard(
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

export function isPreviewPage(url: string, hostId?: string): boolean {
  if (REMOTE_PREVIEW_URL.test(url)) return true;
  if (!hostId) return false;
  try {
    return isLoopbackHost(new URL(url).hostname);
  } catch {
    return false;
  }
}

export function previewTab(session: BrowserSessionEntry): BrowserEntry | undefined {
  const tab = session.previewTabId ? session.tabs.get(session.previewTabId) : undefined;
  if (!tab || tab.agentTab !== undefined) return undefined;
  return isPreviewPage(tab.view.webContents.getURL(), session.hostId) ? tab : undefined;
}

export function temporaryBrowserPartition(): string {
  return `${TEMPORARY_BROWSER_PARTITION_PREFIX}${randomUUID()}`;
}

export function remoteBrowserSessionId(hostId: string, sessionId: string): string {
  return `remote:${encodeURIComponent(hostId)}:${encodeURIComponent(sessionId)}`;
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

export function isTemporaryBrowserPartition(partition: string): boolean {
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


export function withDefaultScheme(raw: string): string {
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
// dot (a domain). Bare words like "hi" fail this and become a search instead,
// as do bare numbers like "2.5" or "1.2.3" that the URL parser expands to IPv4.
export function looksLikeHost(raw: string): boolean {
  if (/^\d+(?:\.\d+){1,2}$/.test(raw)) return false;
  const host = raw.split(/[/?#]/, 1)[0];
  if (host === "") return false;
  if (host.startsWith("[") && host.includes("]")) return true;
  if (/:\d+$/.test(host)) return true;
  return host.includes(".");
}

export function searchURL(query: string): string {
  return `https://www.google.com/search?q=${encodeURIComponent(query)}`;
}

export function isWindowsAbsolutePath(raw: string): boolean {
  return /^[a-zA-Z]:[\\/]/.test(raw);
}

export function isPosixAbsolutePath(raw: string): boolean {
  return raw.startsWith("/");
}

export function localPathToFileURL(raw: string): string {
  if (isWindowsAbsolutePath(raw)) {
    const normalized = raw.replace(/\\/g, "/");
    return `file:///${encodePathSegments(normalized).replace(/^([A-Za-z])%3A(?=\/)/, "$1:")}`;
  }
  return `file://${encodePathSegments(raw)}`;
}

export function encodePathSegments(pathname: string): string {
  return pathname.split("/").map(encodeURIComponent).join("/");
}

export function isLocalhostLike(raw: string): boolean {
  return /^(localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[::1\])(?::\d+)?(?:[/?#]|$)/i.test(
    raw,
  );
}

export function emptyNavState(viewId: string): BrowserNavState {
  return {
    viewId,
    url: "",
    title: "",
    canGoBack: false,
    canGoForward: false,
    isLoading: false,
  };
}

export function emptyTabsState(viewId: string): BrowserTabsState {
  return { viewId, activeTabId: "", tabs: [] };
}

export function emptyDevToolsState(viewId: string): BrowserDevToolsState {
  return { viewId, open: false, activeTabId: "", placement: "undocked" };
}

export function activeEntry(session: BrowserSessionEntry): BrowserEntry {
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
export function isTabOnScreen(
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
export function agentTargetId(session: BrowserSessionEntry): string {
  const own = session.agentTargetTabId;
  return own && session.tabs.has(own) ? own : session.activeTabId;
}

export function agentEntry(session: BrowserSessionEntry): BrowserEntry {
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
export function bindAgentTarget(session: BrowserSessionEntry): void {
  const own = session.agentTargetTabId;
  if (own && session.tabs.has(own)) return;
  if (own !== undefined) session.agentRetargetPending = true;
  // A viewer tab (the agent browser's page, shown) is never the agent's own:
  // agent-browser cannot target it. The agent keeps following the person's
  // tab until it has a real one, so their next selection frees it.
  const front = session.tabs.get(session.activeTabId);
  session.agentTargetTabId = front && front.agentTab === undefined ? front.tabId : undefined;
}

/**
 * The tab an agent command starting now will act on: its bound target if that
 * tab still exists, otherwise the tab in front, as bindAgentTarget picks it.
 */
export function liveAgentTargetTab(session: BrowserSessionEntry): BrowserEntry | undefined {
  const own = session.agentTargetTabId;
  if (own && session.tabs.has(own)) return session.tabs.get(own);
  const front = session.tabs.get(session.activeTabId);
  return front && front.agentTab === undefined ? front : undefined;
}

/**
 * Whether a running agent command acts on this tab: a native tab it targets,
 * or a remote agent tab while the agent has no native target (it is working
 * in its own remote browser).
 */
export function agentCommandOnTab(session: BrowserSessionEntry, entry: BrowserEntry): boolean {
  if (session.agentBrowserCommands <= 0) return false;
  if (entry.agentTab !== undefined)
    return session.agentTargetTabId === undefined || session.agentTargetTabId === entry.tabId;
  return session.agentTargetTabId === entry.tabId;
}

export function isBlankView(entry: BrowserEntry): boolean {
  const url = entry.view.webContents.getURL();
  return !url || (url === "about:blank" && entry.blankPopup !== true);
}

// Viewers report only web addresses: a titled agent page without one is a file or the like.
export function isBlankBrowserEntry(entry: BrowserEntry): boolean {
  const { emptyWhenBlank, listed, remote } = entry;
  return isBlankView(entry) ||
    (emptyWhenBlank === true && listed !== undefined && !listed.url && !remote?.url && (!listed.title || listed.title === "about:blank"));
}

// agent-browser-runtime.ts's parseAgentBrowserJSON throws this exact code for
// any command the automation runtime's own process reports success:false for
// (e.g. its internal tab registry not recognizing a tabId session.tabs still
// has) — distinguishing it from an unrelated failure (the binary missing,
// the runtime already disposed, a malformed response) that a close-tab
// fallback should NOT quietly swallow.
export function isAgentBrowserCommandFailure(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "AGENT_BROWSER_COMMAND_FAILED",
  );
}

export function isAgentBrowserTimeout(error: unknown): boolean {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "AGENT_BROWSER_TIMEOUT",
  );
}

export function isBrowserTargetMismatch(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "BROWSER_TARGET_MISMATCH",
  );
}

export function isAgentBrowserWaitTimeout(error: unknown): boolean {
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

export function isStaleReferenceError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    error.code === "STALE_REFERENCE",
  );
}

export function tabResult(
  entry: BrowserEntry,
  active: boolean,
): BrowserTabState & { untrustedExternalContent: true } {
  const { url, title, isLoading } = entry.driver().page();
  const effectiveUrl = url === "about:blank" ? "" : url;
  const pendingUrl = entry.agentTab === undefined ? (entry.pendingNavigation?.url ?? entry.navigatingUrl) : undefined;
  return {
    id: entry.tabId,
    url,
    ...(pendingUrl && pendingUrl !== effectiveUrl ? { pendingUrl } : {}),
    title,
    active,
    ...(isLoading ? { isLoading: true } : {}),
    muted: entry.view.webContents.isAudioMuted(),
    ...(entry.audible ? { audible: true } : {}),
    ...(entry.blankPopup ? { blankPopup: true } : {}),
    ...(entry.favicon ? { favicon: entry.favicon } : {}),
    ...(entry.agentTab !== undefined ? { remote: { tabId: entry.agentTab } } : {}),
    untrustedExternalContent: true,
  };
}

// Renderer IPC deliberately keeps the real URL for the address bar and tab
// navigation. Agent/daemon responses use this separate projection because they
// are retained in tool output and transcripts.
export function agentTabResult(
  entry: BrowserEntry,
  active: boolean,
): BrowserTabState & { untrustedExternalContent: true } {
  const tab = tabResult(entry, active);
  return {
    ...tab,
    url: sanitizeBrowserURL(tab.url),
    ...(tab.pendingUrl ? { pendingUrl: sanitizeBrowserURL(tab.pendingUrl) } : {}),
    title: sanitizeBrowserTitle(tab.title),
  };
}

export function agentTabsResult(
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

export function agentActionTarget(entry: BrowserEntry): {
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


export function parseSnapshotDelta(value: unknown): SnapshotDelta {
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
      ...(typeof snapshot.unifiedDiff === "string"
        ? { unifiedDiff: snapshot.unifiedDiff }
        : {}),
      ...(snapshot.treeChange !== undefined
        ? { treeChange: snapshot.treeChange }
        : {}),
    };
  }
  throw invalid();
}

export function agentNavState(state: BrowserNavState): BrowserNavState {
  return {
    ...state,
    url: sanitizeBrowserURL(state.url),
    ...(state.pendingUrl ? { pendingUrl: sanitizeBrowserURL(state.pendingUrl) } : {}),
    title: sanitizeBrowserTitle(state.title),
    ...(state.error ? { error: sanitizeURLsInText(state.error) } : {}),
  };
}

export function agentURLResult(result: unknown): unknown {
  if (!result || typeof result !== "object" || !("url" in result))
    return result;
  return {
    ...result,
    url: sanitizeBrowserURL(String(result.url ?? "")),
  };
}

export function listTabs(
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

export function pushTabsState(
  options: BrowserViewHostOptions,
  session: BrowserSessionEntry,
  change?: BrowserTabsState["change"],
): BrowserTabsState {
  const state = listTabs(session, change);
  shellContents(options).send("browser:tabsState", state);
  return state;
}

export function shellContents(options: BrowserViewHostOptions): WebContents {
  const contents = options.shellWebContents ?? options.mainWindow.webContents;
  if (!contents)
    throw new Error("Browser view host requires shell WebContents");
  return contents;
}


export function originOf(url: string): string | undefined {
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

// Fetched through the tab's own isolated partition (not the shell session), so
// it carries whatever cookies/proxy config that site's tab already has, and
// resized/re-encoded like other browser-view thumbnail capture in this file.

export function pushNavState(
  options: BrowserViewHostOptions,
  entry: BrowserEntry,
): BrowserNavState {
  entry.state = readNavState(entry);
  shellContents(options).send("browser:navState", entry.state);
  return entry.state;
}

// Drives the agent browser page an agent tab shows, through its viewer.

export function isHardReloadShortcut(input: BrowserShortcutInput, isMac: boolean): boolean {
  const primary = isMac ? input.meta && !input.control : input.control && !input.meta;
  return primary && input.shift && !input.alt && input.key.toLowerCase() === "r";
}

export function readNavState(entry: BrowserEntry): BrowserNavState {
  const page = entry.driver().page();
  const url = page.url === "about:blank" && entry.blankPopup !== true ? "" : page.url;
  const pendingUrl = entry.agentTab === undefined ? (entry.pendingNavigation?.url ?? entry.navigatingUrl) : undefined;
  return {
    viewId: entry.state.viewId,
    ...page,
    // about:blank is the cleared/blank state — surface it as an empty url so
    // the panel renders its "enter a URL" empty state and the address bar is
    // blank rather than showing "about:blank".
    url,
    ...(pendingUrl && pendingUrl !== url ? { pendingUrl } : {}),
    // Only while the tab is still on the refusing site.
    ...(entry.siteBlock && hostOf(page.url) === entry.siteBlock.host ? { siteBlock: entry.siteBlock } : {}),
  };
}

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}


export function objectValue(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}


export function stringArg(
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

export function numberArg(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return 0;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function networkDurationArg(value: unknown): number {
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

export function normalizeAgentBrowserURL(input: string): string {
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

export function externalText(
  value: unknown,
  maxBytes = MAX_EXTERNAL_TEXT_BYTES,
): string {
  const raw = value == null ? "" : String(value);
  const bytes = Buffer.from(raw, "utf8");
  if (bytes.length <= maxBytes) return raw;
  return `${bytes.subarray(0, maxBytes).toString("utf8")}\n[Content truncated at ${maxBytes} bytes]`;
}

export function markUntrusted(value: string): string {
  const escaped = value
    .replaceAll(UNTRUSTED_BEGIN, `\\u003c${UNTRUSTED_BEGIN.slice(1)}`)
    .replaceAll(UNTRUSTED_END, `\\u003c${UNTRUSTED_END.slice(1)}`);
  return `${UNTRUSTED_BEGIN}\n${escaped}\n${UNTRUSTED_END}`;
}

export function browserSignalMessages(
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

export function normalizeNativeMessages(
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

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted)
    throw browserError(
      "BROWSER_COMMAND_CANCELED",
      "Browser command was canceled",
    );
}

export function abortableBrowserResult<T>(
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

export function browserError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

