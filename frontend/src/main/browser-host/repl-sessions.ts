import { nativeImage } from "electron";
import { PanelBrowserRuntime } from "@ao/browser-engine-optional/cdp";
import {
  BrowserReplSession,
  SerialTaskQueue,
  validateReplRunTimeoutMs,
} from "@ao/browser-engine-optional/repl";
import type {
  AgentBrowserTargetProvider,
  ApprovalDecision,
  ApprovalMode,
  ApprovalPromptRequest,
  ApprovalSiteRule,
  OpenBrowserTab,
  PanelBrowserRuntime as PanelBrowserRuntimeContract,
  ReplDecodedImage,
  ReplImageResizer,
  ReplRunResult,
  ReplSandbox,
  SecretGuard,
} from "./engine-contract";
import type { BrowserRuntimeExecuteContext } from "../browser-runtime-link";
import type {
  BrowserEntry,
  BrowserSessionEntry,
  BrowserViewHostOptions,
} from "./types";
import {
  sanitizeBrowserTitle,
  sanitizeBrowserURL,
} from "../../shared/browser-sanitize";
import { ensureDebugger } from "./network-capture";
import {
  agentEntry,
  browserError,
  isBlankBrowserEntry,
  isTabOnScreen,
  throwIfAborted,
} from "./utils";
import {
  emulateAgentFocus,
  vaultCdp,
  vaultDocumentKey,
} from "./webcontents-wiring";

/** Longest `browser_run` timeout the host accepts (the engine default is 300 s). */
const MAX_REPL_TIMEOUT_MS = 120_000;
const MAX_REPL_TOTAL_IMAGE_BYTES = 660 * 1024;

function needsAgentFocusEmulation(
  session: BrowserSessionEntry,
  entry: BrowserEntry,
): boolean {
  return entry.agentTab === undefined && !isTabOnScreen(session, entry);
}

function isUntouchedBlankTab(
  session: BrowserSessionEntry,
  entry: BrowserEntry,
): boolean {
  if (entry.agentTab !== undefined) return false;
  if (session.previewTabId === entry.tabId) return false;
  if (entry.pendingNavigation) return false;
  const wc = entry.view.webContents;
  if (!wc || wc.isDestroyed?.()) return false;
  if (!isBlankBrowserEntry(entry)) return false;
  if (wc.isLoading?.()) return false;
  if (wc.canGoBack?.() || wc.canGoForward?.()) return false;
  return true;
}

// The engine cannot see a dialog the page opened while loading, before it
// attached, and Chromium answers no command until that closes.
const unlessUnanswered = (command: Promise<void>): Promise<unknown> =>
  Promise.race([command.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 1_000))]);

/**
 * Reports whether the optional `@orchestratorinc/browser-engine` package is
 * active in this build (false when aliased to the OSS `engine-stub.ts`).
 */
export function isBrowserEngineAvailable(): boolean {
  return (
    (BrowserReplSession as unknown as { isEngineStub?: boolean }).isEngineStub !== true &&
    (PanelBrowserRuntime as unknown as { isEngineStub?: boolean }).isEngineStub !== true
  );
}

type NativeImageLike = {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width?: number; height?: number; quality?: "good" }): NativeImageLike;
  toPNG(): Buffer;
  toJPEG(quality: number): Buffer;
};
type NativeImageApi = { createFromBuffer(buffer: Buffer): NativeImageLike };

function electronNativeImage(): NativeImageApi | undefined {
  try {
    return typeof nativeImage?.createFromBuffer === "function" ? nativeImage : undefined;
  } catch {
    return undefined; // Mocked `electron` modules may not define `nativeImage`.
  }
}

/** `display()` image codec for the engine, backed by Electron's `nativeImage`. */
export function createNativeImageResizer(
  api: NativeImageApi | undefined = electronNativeImage(),
): ReplImageResizer | undefined {
  if (!api) return undefined;
  const wrap = (img: NativeImageLike): ReplDecodedImage => {
    const { width, height } = img.getSize();
    return {
      width,
      height,
      resize: (w, h) => wrap(img.resize({ width: w, height: h, quality: "good" })),
      toPng: () => img.toPNG(),
      toJpeg: (quality) => img.toJPEG(quality),
    };
  };
  return {
    decode: (bytes) => {
      const img = api.createFromBuffer(Buffer.from(bytes));
      return img.isEmpty() ? null : wrap(img);
    },
  };
}

function parseApprovalMode(value: unknown): ApprovalMode | undefined {
  return value === "off" || value === "risky" || value === "every-submit" ? value : undefined;
}

function parseSiteRules(value: unknown): ApprovalSiteRule[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((rule) =>
    rule && typeof rule.site === "string" && typeof rule.category === "string"
      ? [{ site: rule.site, category: rule.category }]
      : [],
  );
}

type CredentialFiller = NonNullable<BrowserViewHostOptions["credentialFiller"]>;

function resolveExplicitOrAgentTab(
  liveSession: BrowserSessionEntry,
  targetId: string | undefined,
): BrowserEntry | undefined {
  if (targetId) return liveSession.tabs.get(targetId);
  return liveSession.tabs.size ? agentEntry(liveSession) : undefined;
}

/**
 * Answers the engine's secret-guard questions from the vault credential
 * filler. The engine owns which actions need which check and the error codes.
 */
export function createCredentialSecretGuard(
  filler: CredentialFiller,
  liveSession: () => BrowserSessionEntry,
): SecretGuard {
  const tab = (targetId?: string) => resolveExplicitOrAgentTab(liveSession(), targetId);
  const probe = (sessionId: string, targetId: string, selector: string) => {
    const entry = tab(targetId);
    return entry ? filler.selectorProbeBlocked(sessionId, vaultDocumentKey(entry), { selector }) : undefined;
  };
  return {
    hasFilledSecret: ({ sessionId, targetId }) => Boolean(probe(sessionId, targetId, "[value]")),
    selectorProbeBlocked: ({ sessionId, targetId }, selector) => probe(sessionId, targetId, selector),
    screenshotBlocked: ({ sessionId, targetId }) => {
      const entry = tab(targetId);
      return entry && filler.screenshotBlocked(sessionId, vaultDocumentKey(entry), vaultCdp(entry));
    },
    keyPressBlocked: ({ sessionId, targetId }) => {
      const entry = tab(targetId);
      return entry && filler.keyPressBlocked(sessionId, vaultDocumentKey(entry), vaultCdp(entry));
    },
    scrubResult: (result, { sessionId, targetId }) => {
      const entry = tab(targetId);
      return entry
        ? filler.scrubLive(sessionId, vaultDocumentKey(entry), vaultCdp(entry), result)
        : filler.scrub(sessionId, result);
    },
  };
}

export type ReplSessionManagerDeps = {
  options: BrowserViewHostOptions;
  agentBrowserTargets: (session: BrowserSessionEntry, creation?: "agent" | "background") => AgentBrowserTargetProvider;
  keepAgentTabPainted: (session: BrowserSessionEntry, entry: BrowserEntry) => Promise<void>;
  reconcileZoom: (session: BrowserSessionEntry, entry: BrowserEntry) => number | null;
  setExplicitViewport: (session: BrowserSessionEntry, entry: BrowserEntry, active: boolean) => void;
  closeBlankPlaceholder?: (session: BrowserSessionEntry, tabId: string, showTabId: string) => void;
  onAgentActivityTabChange?: (session: BrowserSessionEntry, tabId: string | undefined) => void;
  enableApprovals?: boolean;
};

type ActiveReplRun = {
  session: BrowserSessionEntry;
  requestApproval: BrowserRuntimeExecuteContext["requestApproval"] | undefined;
  /** Aborts when the run is canceled or over. */
  signal: AbortSignal;
  /** Added to the run's output. */
  notes: string[];
  blankPlaceholderId: string | null;
};

type ManagedReplSession = {
  sessionId: string;
  session: BrowserSessionEntry;
  repl: ReplSandbox;
  activeRun: ActiveReplRun | null;
  explicitViewportTabs: Set<string>;
  disposed: boolean;
};

export type ReplRunResponse = ReplRunResult & {
  reset?: boolean;
  untrustedExternalContent: true;
};

export type ReplSessionManager = {
  run: (
    session: BrowserSessionEntry,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    context: BrowserRuntimeExecuteContext | undefined,
    onRetargetReported: () => void,
  ) => Promise<ReplRunResponse>;
  onPopupCreated: (
    session: BrowserSessionEntry,
    opener: BrowserEntry,
    popup: BrowserEntry,
  ) => void;
  onTabCrashed: (session: BrowserSessionEntry, entry: BrowserEntry) => void;
  onTabClosed: (session: BrowserSessionEntry, tabId: string) => void;
  hasSessions: () => boolean;
  /** True while a `browser_run` of this session is acting on this tab. */
  isRunDrivingTab: (sessionId: string, tabId: string) => boolean;
  dispose: (sessionId: string) => Promise<void>;
  disposeAll: () => Promise<void>;
};

export function createReplSessionManager(deps: ReplSessionManagerDeps): ReplSessionManager {
  const {
    options,
    agentBrowserTargets,
    keepAgentTabPainted,
    reconcileZoom,
    setExplicitViewport,
    closeBlankPlaceholder,
    onAgentActivityTabChange,
  } = deps;
  const enableApprovals = (deps.enableApprovals ?? options.enableApprovals) !== false;
  const sessions = new Map<string, ManagedReplSession>();
  // The engine queues `repl.run()` itself, but the host's per-run prep (reset,
  // tab activation, `activeRun` for approvals) must not interleave with an
  // earlier run either, so each session's prep + run share one FIFO slot.
  const runQueues = new Map<string, {
    queue: SerialTaskQueue;
    lifetime: AbortController;
    pending: number;
  }>();

  const enqueueRun = async <T>(
    sessionId: string,
    signal: AbortSignal | undefined,
    task: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    const slot = runQueues.get(sessionId) ?? {
      queue: new SerialTaskQueue(),
      lifetime: new AbortController(),
      pending: 0,
    };
    runQueues.set(sessionId, slot);
    slot.pending++;
    try {
      const live = signal ? AbortSignal.any([signal, slot.lifetime.signal]) : slot.lifetime.signal;
      return await slot.queue.run(() => {
        throwIfAborted(live);
        return task(live);
      }, live);
    } finally {
      if (--slot.pending === 0) runQueues.delete(sessionId);
    }
  };

  const requirePanelRuntime = (): PanelBrowserRuntimeContract => {
    if (!isBrowserEngineAvailable()) {
      throw browserError(
        "BROWSER_ENGINE_UNAVAILABLE",
        "browser_run requires the optional browser automation engine, which is not available in this OSS build",
      );
    }
    const runtime = options.agentBrowserRuntime;
    if (!(runtime instanceof PanelBrowserRuntime)) {
      throw browserError(
        "BROWSER_REPL_UNAVAILABLE",
        "browser_run requires the built-in Panel browser engine (disable AO_BROWSER_ENGINE=legacy)",
      );
    }
    return runtime;
  };

  const clearExplicitViewports = (
    managed: ManagedReplSession,
    session: BrowserSessionEntry,
  ): void => {
    for (const tabId of managed.explicitViewportTabs) {
      const entry = session.tabs.get(tabId);
      if (entry) setExplicitViewport(session, entry, false);
    }
    managed.explicitViewportTabs.clear();
  };

  const checkTarget = (session: BrowserSessionEntry, entry: BrowserEntry, signal?: AbortSignal) => {
    throwIfAborted(signal);
    if (session.tabs.get(entry.tabId) !== entry || entry.view.webContents.isDestroyed?.()) {
      throw browserError("BROWSER_TARGET_MISMATCH", "Tab closed while preparing it");
    }
  };

  const prepareEntryForRepl = async (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
    frameManager: ReturnType<PanelBrowserRuntimeContract["getFrameManager"]>,
    signal?: AbortSignal,
  ): Promise<void> => {
    await entry.ready;
    checkTarget(session, entry, signal);
    const hasPendingDialog = Boolean(frameManager.getPendingDialog(entry.tabId));
    const emulateFocus = needsAgentFocusEmulation(session, entry);
    if (emulateFocus && !hasPendingDialog) {
      await unlessUnanswered(ensureDebugger(entry));
      checkTarget(session, entry, signal);
    }
    await keepAgentTabPainted(session, entry);
    checkTarget(session, entry, signal);
    reconcileZoom(session, entry);
    if (emulateFocus && !hasPendingDialog) {
      await unlessUnanswered(emulateAgentFocus(entry));
    }
  };

  const createManagedSession = (
    session: BrowserSessionEntry,
    runtime: PanelBrowserRuntimeContract,
  ): ManagedReplSession => {
    const sessionId = session.sessionId;
    const managed: ManagedReplSession = {
      sessionId,
      session,
      repl: null as unknown as ReplSandbox,
      activeRun: null,
      explicitViewportTabs: new Set(),
      disposed: false,
    };

    const frameManager = runtime.getFrameManager();
    const currentSession = () => managed.activeRun?.session ?? managed.session;
    const assertOpen = () => {
      if (managed.disposed) {
        throw browserError("BROWSER_SESSION_CLOSED", "The desktop browser session was closed");
      }
    };
    const focusAgentTab = async (liveSession: BrowserSessionEntry, entry: BrowserEntry) => {
      const run = managed.activeRun;
      throwIfAborted(run?.signal);
      await prepareEntryForRepl(liveSession, entry, frameManager, run?.signal);
      assertOpen();
      checkTarget(liveSession, entry, run?.signal);
      if (managed.activeRun !== run)
        throw browserError("BROWSER_TARGET_MISMATCH", "Tab closed while selecting it");
      liveSession.agentTargetTabId = entry.tabId;
      liveSession.nativeActiveTabId = entry.tabId;
      onAgentActivityTabChange?.(liveSession, entry.tabId);
    };
    const forgetAgentTab = (liveSession: BrowserSessionEntry, targetId: string) => {
      if (liveSession.agentTargetTabId === targetId) {
        liveSession.agentTargetTabId = undefined;
        onAgentActivityTabChange?.(liveSession, undefined);
      }
      if (liveSession.nativeActiveTabId === targetId) {
        liveSession.nativeActiveTabId = undefined;
      }
    };

    const reclaimBlankPlaceholder = (
      liveSession: BrowserSessionEntry,
      replacementId: string,
    ) => {
      const run = managed.activeRun;
      const placeholderId = run?.blankPlaceholderId;
      if (!run || !placeholderId || placeholderId === replacementId) return;
      run.blankPlaceholderId = null;
      const placeholder = liveSession.tabs.get(placeholderId);
      if (!placeholder || !isUntouchedBlankTab(liveSession, placeholder)) return;
      for (const tab of liveSession.tabs.values()) {
        if (tab.tabId !== placeholderId && tab.openedByAgent !== true) return;
      }
      closeBlankPlaceholder?.(liveSession, placeholderId, replacementId);
      runtime.reconcileTargets(sessionId);
    };

    const createOwned = async (url: string, background: boolean, signal?: AbortSignal) => {
      assertOpen();
      const run = managed.activeRun;
      if (!run) throw browserError("BROWSER_COMMAND_CANCELED", "No active browser run");
      const lifetime = signal ? AbortSignal.any([run.signal, signal]) : run.signal;
      throwIfAborted(lifetime);
      const liveSession = run.session;
      if (
        url !== "about:blank" &&
        run.blankPlaceholderId === null &&
        liveSession.tabs.size === 1
      ) {
        const [only] = liveSession.tabs.values();
        if (only && isUntouchedBlankTab(liveSession, only)) {
          run.blankPlaceholderId = only.tabId;
        }
      }
      const targets = agentBrowserTargets(liveSession, background ? "background" : "agent");
      const created = await targets.createTarget(url, lifetime);
      const entry = liveSession.tabs.get(created.id);
      if (lifetime.aborted || run !== managed.activeRun || managed.disposed) {
        if (background && entry?.openedByAgent && (entry.agentDebugger ?? entry.view.webContents.debugger) === created.debugger)
          await targets.closeTarget(created.id);
        throw browserError("BROWSER_COMMAND_CANCELED", "Browser run ended during tab creation");
      }
      if (!entry || (entry.agentDebugger ?? entry.view.webContents.debugger) !== created.debugger)
        throw browserError("BROWSER_TARGET_MISMATCH", "Tab closed while opening it");
      if (url !== "about:blank" && created.url === "about:blank")
        run.notes.push(`[system] openTab: ${sanitizeBrowserURL(url)} did not respond within 15 s, so its tab was returned still loading`);
      liveSession.snapshotDeltaBaseline = undefined;
      return created;
    };

    const targetProvider: AgentBrowserTargetProvider = {
      listTargets: () => agentBrowserTargets(currentSession()).listTargets(),
      listOpenTabs: () => {
        const liveSession = currentSession();
        const out: OpenBrowserTab[] = [];
        for (const entry of liveSession.tabs.values()) {
          if (entry.agentTab !== undefined) continue;
          const wc = entry.view.webContents;
          if (!wc || wc.isDestroyed?.()) continue;
          out.push({
            targetId: entry.tabId,
            url: wc.getURL() || entry.state.url || "about:blank",
            title: wc.getTitle() || entry.state.title || "",
            active: entry.tabId === liveSession.activeTabId,
            attached: true,
            ownership: entry.openedByAgent === true ? "owned" : "borrowed",
            ...(entry.favicon ? { faviconUrl: entry.favicon } : {}),
          });
        }
        return out;
      },
      createTarget: async (url) => {
        const created = await createOwned(url, false);
        const liveSession = currentSession();
        const entry = liveSession.tabs.get(created.id);
        if (entry) {
          await focusAgentTab(liveSession, entry);
          reclaimBlankPlaceholder(liveSession, entry.tabId);
        }
        return created;
      },
      withScreenshotTarget: (id, expected, signal, capture) => {
        assertOpen();
        const run = managed.activeRun;
        if (!run) throw browserError("BROWSER_COMMAND_CANCELED", "No active browser run");
        const paint = agentBrowserTargets(run.session).withScreenshotTarget;
        if (!paint) throw browserError("SCREENSHOT_UNAVAILABLE", "Offscreen capture is unavailable");
        return paint(id, expected, AbortSignal.any([run.signal, signal]), async () => {
          assertOpen();
          if (run !== managed.activeRun) throw browserError("BROWSER_COMMAND_CANCELED", "Run ended");
          return capture();
        });
      },
      createBackgroundTarget: (url, signal) => createOwned(url, true, signal),
      activateTarget: async (targetId) => {
        assertOpen();
        const liveSession = currentSession();
        const entry = liveSession.tabs.get(targetId);
        if (!entry || entry.agentTab !== undefined)
          throw browserError("BROWSER_TARGET_MISMATCH", "Tab is no longer available");
        await focusAgentTab(liveSession, entry);
        reclaimBlankPlaceholder(liveSession, entry.tabId);
      },
      attachTab: async (targetId) => {
        assertOpen();
        const liveSession = currentSession();
        const entry = liveSession.tabs.get(targetId);
        if (!entry || entry.agentTab !== undefined) {
          throw browserError("BROWSER_TARGET_MISMATCH", `No open browser tab found for targetId ${targetId}`);
        }
        await focusAgentTab(liveSession, entry);
        return agentBrowserTargets(liveSession).listTargets().find((t) => t.id === targetId);
      },
      attachActiveTab: async () => {
        const liveSession = currentSession();
        const activeId = liveSession.activeTabId;
        const entry = activeId ? liveSession.tabs.get(activeId) : undefined;
        if (!entry || entry.agentTab !== undefined) return null;
        await focusAgentTab(liveSession, entry);
        return agentBrowserTargets(liveSession).listTargets().find((t) => t.id === entry.tabId) ?? null;
      },
      detachTarget: (targetId) => {
        const liveSession = currentSession();
        if (managed.explicitViewportTabs.delete(targetId)) {
          const entry = liveSession.tabs.get(targetId);
          if (entry) setExplicitViewport(liveSession, entry, false);
        }
        forgetAgentTab(liveSession, targetId);
      },
      getTabOwnership: (targetId) => {
        const entry = currentSession().tabs.get(targetId);
        if (!entry || entry.agentTab !== undefined) return undefined;
        return entry.openedByAgent === true ? "owned" : "borrowed";
      },
      closeTarget: (targetId) => {
        const liveSession = currentSession();
        const entry = liveSession.tabs.get(targetId);
        if (entry && entry.openedByAgent !== true) {
          if (managed.explicitViewportTabs.delete(targetId)) {
            setExplicitViewport(liveSession, entry, false);
          }
          forgetAgentTab(liveSession, targetId);
          return "outside-agent-tabs";
        }
        managed.explicitViewportTabs.delete(targetId);
        agentBrowserTargets(liveSession).closeTarget(targetId);
        forgetAgentTab(liveSession, targetId);
        liveSession.snapshotDeltaBaseline = undefined;
        return "closed";
      },
    };

    // The engine classifies every action and only calls this for ones that
    // need the user; relay them to the daemon for the current run.
    const approvalPrompt = async (request: ApprovalPromptRequest): Promise<ApprovalDecision> => {
      const activeRun = managed.activeRun;
      const stale = () =>
        managed.activeRun !== activeRun || request.signal?.aborted || activeRun?.signal?.aborted;
      if (!activeRun || request.sessionId !== sessionId || stale()) return { approved: false, reason: "no active run" };
      if (!activeRun.requestApproval) return { approved: true };
      const { sessionId: _sessionId, signal: _signal, ...prompt } = request;
      const reply = await activeRun.requestApproval(prompt, request.signal);
      if (stale()) return { approved: false, reason: "run aborted" };
      return {
        approved: reply.approved,
        ...(reply.timedOut ? { timedOut: true } : {}),
        ...(reply.reason ? { reason: reply.reason } : {}),
      };
    };

    managed.repl = new BrowserReplSession({
      sessionId,
      runtime,
      frameManager,
      targetProvider,
      ...(enableApprovals ? { approvalPrompt } : {}),
      ...(options.credentialFiller
        ? { secretGuard: createCredentialSecretGuard(options.credentialFiller, currentSession) }
        : {}),
      imageResizer: createNativeImageResizer(),
      maxTotalImageBytes: MAX_REPL_TOTAL_IMAGE_BYTES,
      maxTimeoutMs: MAX_REPL_TIMEOUT_MS,
      onViewportOverrideChange: (targetId, size) => {
        const liveSession = currentSession();
        const entry = liveSession.tabs.get(targetId);
        if (size !== null) {
          managed.explicitViewportTabs.add(targetId);
        } else {
          managed.explicitViewportTabs.delete(targetId);
        }
        if (entry) setExplicitViewport(liveSession, entry, size !== null);
      },
      onAfterNavigate: async (targetId) => {
        const run = managed.activeRun;
        const isStopped = () =>
          managed.disposed ||
          run?.signal?.aborted === true ||
          (run !== null && managed.activeRun !== run);
        if (isStopped()) return;
        const liveSession = currentSession();
        const entry = liveSession.tabs.get(targetId);
        if (!entry) return;
        // Re-prime offscreen tabs whose renderer swapped on cross-process
        // page.goto(), restore focus emulation, and reconcile agent-tab zoom.
        await keepAgentTabPainted(liveSession, entry);
        if (isStopped()) return;
        const afterPrime = currentSession();
        if (afterPrime.tabs.get(targetId) !== entry) return;
        if (
          needsAgentFocusEmulation(afterPrime, entry) &&
          !frameManager.getPendingDialog(entry.tabId)
        ) {
          await ensureDebugger(entry).catch(() => undefined);
          await emulateAgentFocus(entry);
          if (isStopped()) return;
        }
        reconcileZoom(afterPrime, entry);
      },
    });
    return managed;
  };

  const getOrCreateSession = (
    session: BrowserSessionEntry,
    runtime: PanelBrowserRuntimeContract,
  ): ManagedReplSession => {
    const existing = sessions.get(session.sessionId);
    if (existing && !existing.disposed) {
      existing.session = session;
      return existing;
    }
    const created = createManagedSession(session, runtime);
    sessions.set(session.sessionId, created);
    return created;
  };

  const dispose = async (sessionId: string): Promise<void> => {
    // Preparation and queued work may predate the managed REPL or activeRun.
    runQueues.get(sessionId)?.lifetime.abort();
    const managed = sessions.get(sessionId);
    if (!managed) return;
    sessions.delete(sessionId);
    managed.disposed = true;
    managed.activeRun = null;
    clearExplicitViewports(managed, managed.session);
    await managed.repl.dispose().catch(() => undefined);
  };

  const run = async (
    session: BrowserSessionEntry,
    args: Record<string, unknown>,
    signal: AbortSignal | undefined,
    context: BrowserRuntimeExecuteContext | undefined,
    onRetargetReported: () => void,
  ): Promise<ReplRunResponse> => {
    throwIfAborted(signal);
    const runtime = requirePanelRuntime();

    const reset = args.reset === true;
    const rawCode = args.code;
    if (rawCode !== undefined && rawCode !== null && typeof rawCode !== "string") {
      throw browserError("INVALID_ARGUMENT", "code must be a string");
    }
    const code = typeof rawCode === "string" ? rawCode : "";
    if (!reset && !code.trim()) {
      throw browserError("INVALID_ARGUMENT", "code is required unless reset is true");
    }
    const timeoutMs = validateReplRunTimeoutMs(args.timeoutMs ?? undefined, MAX_REPL_TIMEOUT_MS);
    const artifactDir = typeof args._artifactDir === "string" ? args._artifactDir : undefined;
    const approvalMode = parseApprovalMode(args._approvalMode);
    const siteRules = parseSiteRules(args._approvalSiteRules);

    return enqueueRun(session.sessionId, signal, async (signal) => {
      const managed = getOrCreateSession(session, runtime);
      if (reset) {
        await managed.repl.reset();
        clearExplicitViewports(managed, session);
        throwIfAborted(signal);
        if (!code.trim()) {
          return {
            ok: true,
            reset: true,
            output: "",
            logs: [],
            truncated: false,
            durationMs: 0,
            untrustedExternalContent: true,
          };
        }
      }

      const currentRuntimeTarget = runtime.getActiveTargetId(session.sessionId);
      const entry =
        (currentRuntimeTarget && !session.agentRetargetPending
          ? session.tabs.get(currentRuntimeTarget)
          : undefined) ?? (session.tabs.size > 0 ? agentEntry(session) : undefined);
      let retargetNote: string | undefined;
      if (entry) {
        await prepareEntryForRepl(session, entry, runtime.getFrameManager(), signal);
        checkTarget(session, entry, signal);
        if (
          session.agentRetargetPending ||
          !currentRuntimeTarget ||
          !session.tabs.has(currentRuntimeTarget)
        ) {
          runtime.setActiveTargetId(session.sessionId, entry.tabId);
        }
        onAgentActivityTabChange?.(session, entry.tabId);
        if (session.agentRetargetPending) {
          onRetargetReported();
          const safeTitle = sanitizeBrowserTitle(
            entry.view.webContents.getTitle() || entry.state.title || "Untitled",
          );
          const safeUrl = sanitizeBrowserURL(entry.view.webContents.getURL() || entry.state.url || "");
          retargetNote = `[system] previous active tab was closed; switched to ${safeTitle} (${safeUrl})`;
        }
      }

      throwIfAborted(signal);
      const over = new AbortController();
      const activeRun: ActiveReplRun = {
        session,
        requestApproval: context?.requestApproval,
        signal: AbortSignal.any([signal, over.signal]),
        notes: retargetNote ? [retargetNote] : [],
        blankPlaceholderId: null,
      };
      managed.activeRun = activeRun;
      let result: ReplRunResult;
      try {
        result = await managed.repl.run(code, {
          timeoutMs,
          signal,
          artifactDir,
          // Without a daemon-stamped mode the engine asks as in "risky".
          ...(enableApprovals ? { approvalMode, siteRules } : {}),
        });
      } finally {
        over.abort();
        if (managed.activeRun === activeRun) {
          managed.activeRun = null;
          // A dialog the run left open on a user's tab is shown to the user.
          for (const tab of managed.session.tabs.values()) {
            if (tab.openedByAgent !== true) tab.releaseHeldDialogs?.();
          }
        }
      }

      for (const note of activeRun.notes) {
        result = {
          ...result,
          logs: [...result.logs, { level: "log", text: note }],
          output: result.output ? `${result.output}\n${note}` : note,
        };
      }
      return { ...result, ...(reset ? { reset: true } : {}), untrustedExternalContent: true };
    });
  };

  return {
    run,
    onPopupCreated: (session, opener, popup) => {
      const managed = sessions.get(session.sessionId);
      if (!managed || managed.disposed) return;
      const wc = popup.view.webContents;
      const live = wc && !wc.isDestroyed?.();
      managed.repl.emitPageEvent(opener.tabId, "popup", {
        targetId: popup.tabId,
        url: (live ? wc.getURL() : "") || popup.state.url || "",
        title: (live ? wc.getTitle() : "") || popup.state.title || "",
      });
    },
    onTabCrashed: (session, entry) => {
      const managed = sessions.get(session.sessionId);
      if (!managed || managed.disposed) return;
      managed.repl.emitPageEvent(entry.tabId, "crash");
    },
    onTabClosed: (session, tabId) => {
      const managed = sessions.get(session.sessionId);
      if (!managed || managed.disposed) return;
      if (managed.activeRun?.blankPlaceholderId === tabId) {
        managed.activeRun.blankPlaceholderId = null;
      }
      managed.explicitViewportTabs.delete(tabId);
      managed.repl.emitPageEvent(tabId, "close");
    },
    hasSessions: () => sessions.size > 0 || runQueues.size > 0,
    isRunDrivingTab: (sessionId, tabId) => {
      const managed = sessions.get(sessionId);
      if (!managed?.activeRun || managed.disposed) return false;
      const runtime = options.agentBrowserRuntime;
      return runtime instanceof PanelBrowserRuntime && runtime.getActiveTargetId(sessionId) === tabId;
    },
    dispose,
    disposeAll: async () => {
      const ids = new Set([...sessions.keys(), ...runQueues.keys()]);
      await Promise.all([...ids].map(dispose));
    },
  };
}
