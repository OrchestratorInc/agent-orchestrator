import type {
  IpcMainEvent,
  IpcMainInvokeEvent,
  Session,
  WebContents,
} from "electron";
import { getDomain } from "tldts";
import { createSigninSelection } from "../browser-signins";
import type {
  BrowserAnnotationActionInput,
  BrowserAnnotationCompleteInput,
  BrowserAnnotationDiscardInput,
  BrowserAnnotationModeInput,
  BrowserAnnotationPageCancelPayload,
  BrowserAnnotationPageSubmitPayload,
  BrowserAnnotationSession,
} from "../../shared/browser-annotations";
import type { BrowserDownloadActionInput } from "../../shared/browser-downloads";
import type { BrowserCookieTarget } from "../../shared/browser-profiles";
import { canOpenInUserBrowser } from "../../shared/browser-site-block";
import type { UserBrowser } from "../user-browser";
import type {
  BrowserBoundsInput,
  BrowserDevToolsInput,
  BrowserDevToolsPlacement,
  BrowserEntry,
  BrowserFindInput,
  BrowserFindState,
  BrowserFindStopInput,
  BrowserHistoryFaviconInput,
  BrowserHistorySuggestInput,
  BrowserMuteTabInput,
  BrowserNavState,
  BrowserNavigateInput,
  BrowserOpenTabInput,
  BrowserSessionEntry,
  BrowserTabInput,
  BrowserTabsState,
  BrowserViewHostOptions,
  TabNavCommand,
} from "./types";
import {
  activeEntry,
  browserError,
  emptyDevToolsState,
  emptyNavState,
  emptyTabsState,
  isAllowedBrowserURL,
  isBlankBrowserEntry,
  listTabs,
  normalizeBrowserURL,
  originOf,
  pushNavState,
  readNavState,
} from "./utils";
import { fetchFaviconFromSession } from "./favicons";
import { viewerRuns } from "./webcontents-wiring";

export type BrowserIpcContext = {
  options: BrowserViewHostOptions;
  entries: Map<string, BrowserSessionEntry>;
  clearingCookiePartitions: Set<string>;
  isPartitionBusy: (partition: string) => boolean;
  ipcDisposers: Array<() => void>;
  shellWebContents: WebContents;
  historyFaviconCache: WeakMap<Session, Map<string, Promise<string | undefined>>>;
  ensureSessionReady: (
    sessionId: string,
    ownerId?: number,
    ownerDestroyed?: () => boolean,
    createInitialTab?: boolean,
  ) => Promise<BrowserSessionEntry>;
  pushDevToolsState: (session: BrowserSessionEntry) => void;
  pushProfileState: (session: BrowserSessionEntry) => void;
  isRendererOwned: (event: IpcMainEvent | IpcMainInvokeEvent, viewId: string) => boolean;
  setBounds: (input: BrowserBoundsInput, zoomFactor?: number) => BrowserBoundsInput | undefined;
  navigate: (input: BrowserNavigateInput) => Promise<BrowserNavState>;
  clear: (viewId: string) => Promise<BrowserNavState>;
  invokeNav: (
    viewId: string,
    command: TabNavCommand,
    cancelForNavigation?: boolean,
    reapplyBounds?: boolean,
  ) => BrowserNavState;
  assertProfileStable: (session: BrowserSessionEntry) => void;
  resetFindState: (entry: BrowserEntry) => void;
  publicFindState: (entry: BrowserEntry) => BrowserFindState;
  pushFindState: (entry: BrowserEntry) => BrowserFindState;
  focusLocation: (session: BrowserSessionEntry) => void;
  activateTab: (session: BrowserSessionEntry, tabId: string) => void;
  closeUserTab: (session: BrowserSessionEntry, tabId: string) => Promise<BrowserTabsState>;
  detachAgentTabs: (session: BrowserSessionEntry) => BrowserTabsState;
  setLastUsedViewId: (viewId: string) => void;
  forgetBrowserShortcutTarget: (viewId: string) => void;
  withBrowserOperation: <T>(
    session: BrowserSessionEntry,
    operation: () => Promise<T>,
  ) => Promise<T>;
  devtoolsAction: (
    session: BrowserSessionEntry,
    operation: BrowserDevToolsInput["operation"],
    placement?: BrowserDevToolsPlacement,
  ) => Promise<unknown>;
  openPersonAgentPage: (session: BrowserSessionEntry, url: string) => Promise<BrowserEntry>;
  openAgentTab: (
    session: BrowserSessionEntry,
    url: string,
    agentTab: string,
    activate: boolean,
  ) => Promise<void>;
  navigateEntry: (entry: BrowserEntry, url: string) => Promise<BrowserNavState>;
  openUserTab: (
    session: BrowserSessionEntry,
    url?: string,
    preview?: boolean,
  ) => Promise<BrowserTabsState>;
  setAnnotationMode: (
    event: IpcMainInvokeEvent,
    input: BrowserAnnotationModeInput,
  ) => void;
  destroy: (viewId: string) => void;
  forwardAnnotationSubmit: (
    event: IpcMainInvokeEvent,
    payload: BrowserAnnotationPageSubmitPayload,
  ) => Promise<unknown>;
  captureAnnotation: (event: IpcMainInvokeEvent) => Promise<unknown>;
  completeAnnotation: (
    event: IpcMainInvokeEvent,
    input: BrowserAnnotationCompleteInput,
  ) => unknown;
  discardAnnotationFromShell: (
    event: IpcMainInvokeEvent,
    input: BrowserAnnotationDiscardInput,
  ) => unknown;
  forwardAnnotationAction: (
    event: IpcMainInvokeEvent,
    input: BrowserAnnotationActionInput,
  ) => unknown;
  forwardAnnotationCancel: (
    event: IpcMainEvent,
    payload: BrowserAnnotationPageCancelPayload,
  ) => void;
  updateAnnotationState: (
    event: IpcMainEvent,
    annotationSession: BrowserAnnotationSession,
  ) => void;
  discardAnnotationFromPage: (event: IpcMainEvent) => void;
};

export function registerBrowserIpcHandlers(ctx: BrowserIpcContext): void {
  const {
    options,
    entries,
    clearingCookiePartitions,
    ipcDisposers,
    shellWebContents,
    historyFaviconCache,
    ensureSessionReady,
    pushDevToolsState,
    pushProfileState,
    isRendererOwned,
    setBounds,
    navigate,
    clear,
    invokeNav,
    assertProfileStable,
    resetFindState,
    publicFindState,
    pushFindState,
    focusLocation,
    activateTab,
    closeUserTab,
    detachAgentTabs,
    forgetBrowserShortcutTarget,
    withBrowserOperation,
    devtoolsAction,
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
    discardAnnotationFromPage,
  } = ctx;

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
    const nav = session.tabs.size ? pushNavState(options, activeEntry(session)) : emptyNavState(session.viewId);
    return { ...nav, instanceId: session.instanceId };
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
      const active = entry?.tabs.get(entry.activeTabId);
      if (!origin || !entry || !active) return undefined;
      const tabSession = (
        active.view.webContents as unknown as WebContents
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
  function cookieContext(event: IpcMainInvokeEvent, viewId: string) {
    const session = isRendererOwned(event, viewId) ? entries.get(viewId) : undefined;
    const tab = session?.tabs.get(session.activeTabId);
    const contents = tab?.view.webContents;
    if (!session || !tab || tab.agentTab !== undefined || !contents?.session || session.profileSwitching) {
      throw browserError("BROWSER_URL_FORBIDDEN", "Cannot change cookies for this tab.");
    }
    if (clearingCookiePartitions.has(session.profilePartition) || ctx.isPartitionBusy(session.profilePartition)) {
      throw browserError("BROWSER_PROFILE_ACTIVE", "This browser profile is busy.");
    }
    return { session, tab, contents, partition: contents.session };
  }
  async function changeCookies<T>(session: BrowserSessionEntry, operation: () => Promise<T>) {
    const { profilePartition } = session;
    clearingCookiePartitions.add(profilePartition);
    try {
      return await withBrowserOperation(session, operation);
    } finally {
      clearingCookiePartitions.delete(profilePartition);
    }
  }
  function cookieTarget(event: IpcMainInvokeEvent, viewId: string) {
    const { session, tab, contents, partition } = cookieContext(event, viewId);
    const origin = originOf(contents.getURL());
    if (!origin || !canOpenInUserBrowser(origin)) {
      throw browserError("BROWSER_URL_FORBIDDEN", "Cannot clear cookies for this tab.");
    }
    const host = new URL(origin).hostname;
    const site = getDomain(host, { allowPrivateDomains: true }) ?? host;
    const target: BrowserCookieTarget = { viewId, webContentsId: contents.id, tabId: tab.tabId, profileId: session.profileId, site };
    return { target, session, partition, origin };
  }
  handle("browser:cookieTarget", (event, viewId: string) => cookieTarget(event, viewId).target);
  handle("browser:clearSiteCookies", async (event, input: BrowserCookieTarget) => {
    const { target, session, partition, origin } = cookieTarget(event, input.viewId);
    if (target.webContentsId !== input.webContentsId || target.tabId !== input.tabId ||
        target.profileId !== input.profileId || target.site !== input.site) {
      throw browserError("BROWSER_URL_FORBIDDEN", "The browser tab, site or profile changed.");
    }
    await changeCookies(session, () => partition.clearData({
      dataTypes: ["cookies"], origins: [origin], originMatchingMode: "origin-in-all-contexts",
    }));
  });
  if (options.readBrowserCookies) {
    const selection = createSigninSelection(options.readBrowserCookies);
    let destination: number | undefined;
    const discard = () => {
      destination = undefined;
      selection.discard();
    };
    ipcDisposers.push(discard);
    handle("browser:discardLocalSignins", (event) => {
      if (event.sender.id === shellWebContents.id && event.senderFrame?.parent === null) discard();
    });
    handle("browser:prepareLocalSignins", (event, input: { viewId: string; profileId: string | null }) => {
      const { session, contents } = cookieContext(event, input.viewId);
      if (event.sender.id !== shellWebContents.id || event.senderFrame?.parent !== null || session.profileId !== input.profileId) {
        throw browserError("BROWSER_URL_FORBIDDEN", "Cannot import into this profile.");
      }
      destination = contents.id;
      return selection.prepare(input);
    });
    handle("browser:importLocalSignins", (event, input: { viewId: string }) => {
      const { session, contents, partition } = cookieContext(event, input.viewId);
      if (event.sender.id !== shellWebContents.id || event.senderFrame?.parent !== null || destination !== contents.id) {
        throw browserError("BROWSER_URL_FORBIDDEN", "The browser tab or profile changed.");
      }
      const { sites, cookies } = selection.select(input);
      discard();
      const origins = sites.map((site) => {
        const origin = new URL("https://" + site);
        if (origin.hostname !== site || getDomain(site, { allowPrivateDomains: true }) !== site) {
          throw browserError("BROWSER_URL_FORBIDDEN", "Cannot import cookies for this site.");
        }
        return origin.origin;
      });
      return changeCookies(session, async () => {
        await partition.clearData({ dataTypes: ["cookies"], origins, originMatchingMode: "origin-in-all-contexts" });
        let failed = 0;
        for (const cookie of cookies) {
          try {
            await partition.cookies.set(cookie);
          } catch {
            failed++;
          }
        }
        return { sites: sites.length, failed };
      });
    });
  }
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
  handle("browser:detachAgentTabs", (event, viewId: string) => {
    const session = entries.get(viewId);
    if (!session || !isRendererOwned(event, viewId))
      return emptyTabsState(viewId);
    if (session.profileSwitching) {
      session.pendingAgentTabDetach = true;
      return listTabs(session);
    }
    return detachAgentTabs(session);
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
  on("browser:newTabsInCloud", (event, input: { viewId: string; enabled: boolean }) => {
    const session = isRendererOwned(event, input.viewId) ? entries.get(input.viewId) : undefined;
    if (session) session.newTabsInCloud = input.enabled === true;
  });
  on("browser:panelUsed", (event, viewId: string) => {
    if (isRendererOwned(event, viewId) && entries.has(viewId))
      ctx.setLastUsedViewId(viewId);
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
      if (input.show) {
        const entry = await openPersonAgentPage(session, url);
        const { address } = input;
        if (address) await withBrowserOperation(session, () => navigateEntry(entry, address));
        return listTabs(session);
      }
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
}
