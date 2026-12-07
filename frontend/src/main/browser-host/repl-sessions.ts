import { nativeImage } from "electron";
import { lstat, mkdir, realpath, writeFile } from "node:fs/promises";
import path from "node:path";
import { PanelBrowserRuntime } from "@ao/browser-engine-optional/cdp";
import {
  BrowserReplSession,
  DEFAULT_MAX_REPL_IMAGES,
  DEFAULT_MAX_REPL_IMAGE_BYTES,
  DEFAULT_MAX_REPL_TOTAL_IMAGE_BYTES,
} from "@ao/browser-engine-optional/repl";
import type {
  AgentBrowserTargetProvider,
  ApprovalRequest,
  DocumentGuardRequest,
  OpenBrowserTab,
  PanelBrowserRuntime as PanelBrowserRuntimeContract,
  ReplImageMimeType,
  ReplOutputEntry,
  ReplOutputImage,
  ReplRunResult,
  ReplSandbox,
  WriteOutputFileResult,
} from "./engine-contract";
import type {
  BrowserRuntimeApprovalCheckRequest,
  BrowserRuntimeExecuteContext,
} from "../browser-runtime-link";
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
  isTabOnScreen,
  throwIfAborted,
} from "./utils";
import {
  emulateAgentFocus,
  vaultCdp,
  vaultDocumentKey,
} from "./webcontents-wiring";

function needsAgentFocusEmulation(
  session: BrowserSessionEntry,
  entry: BrowserEntry,
): boolean {
  return entry.agentTab === undefined && !isTabOnScreen(session, entry);
}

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

export const REPL_IMAGE_MAX_DIMENSION = 1600;
export const REPL_IMAGE_DOWNSCALE_TRIGGER_BYTES = Math.floor(1.5 * 1024 * 1024);
const PRE_DOWNSCALE_IMAGE_BYTES = 16 * 1024 * 1024;
const PRE_DOWNSCALE_TOTAL_IMAGE_BYTES = 32 * 1024 * 1024;
const DEFAULT_REPL_TIMEOUT_MS = 120_000;
const MIN_REPL_TIMEOUT_MS = 1;
const MAX_REPL_TIMEOUT_MS = 120_000;

export type ReplNativeImageHandle = {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width?: number; height?: number; quality?: "good" | "better" | "best" }): ReplNativeImageHandle;
  toPNG(): Buffer;
  toJPEG(quality: number): Buffer;
};

export type ReplNativeImageApi = {
  createFromBuffer(buffer: Buffer): ReplNativeImageHandle;
};

export function formatReplImageDimensionNote(
  originalWidth: number,
  originalHeight: number,
  width: number,
  height: number,
): string | undefined {
  if (
    originalWidth <= 0 ||
    originalHeight <= 0 ||
    width <= 0 ||
    height <= 0 ||
    (originalWidth === width && originalHeight === height)
  ) {
    return undefined;
  }
  const scale = originalWidth / width;
  return `[Image: original ${originalWidth}x${originalHeight}, displayed at ${width}x${height}. Multiply coordinates by ${scale.toFixed(2)} to map to original image.]`;
}

export function formatReplViewportImageNote(
  viewportWidth: number,
  viewportHeight: number,
  width: number,
  height: number,
): string | undefined {
  if (
    viewportWidth <= 0 ||
    viewportHeight <= 0 ||
    width <= 0 ||
    height <= 0 ||
    (viewportWidth === width && viewportHeight === height)
  ) {
    return undefined;
  }
  const scale = viewportWidth / width;
  return `[Image: viewport ${viewportWidth}x${viewportHeight}, displayed at ${width}x${height}. Multiply coordinates by ${scale.toFixed(2)} to map to page.mouse.click(x, y).]`;
}

function defaultNativeImageApi(): ReplNativeImageApi | undefined {
  try {
    return typeof nativeImage?.createFromBuffer === "function" ? nativeImage : undefined;
  } catch {
    return undefined;
  }
}

export function processReplOutputImages(
  images: readonly ReplOutputImage[],
  imageApi: ReplNativeImageApi | undefined = defaultNativeImageApi(),
): { images: ReplOutputImage[]; warnings: ReplOutputEntry[] } {
  const out: ReplOutputImage[] = [];
  const warnings: ReplOutputEntry[] = [];
  let totalBytes = 0;

  for (const raw of images) {
    if (out.length >= DEFAULT_MAX_REPL_IMAGES) {
      warnings.push({
        level: "warn",
        text: `[warning] display() supports at most ${DEFAULT_MAX_REPL_IMAGES} images per run; additional image dropped.`,
      });
      continue;
    }

    let currentBuf: Buffer = Buffer.from(raw.data, "base64");
    let mimeType: ReplImageMimeType = raw.mimeType;
    let width = raw.width;
    let height = raw.height;
    let note = raw.note;
    const vpW =
      typeof raw.viewportWidth === "number" &&
      Number.isFinite(raw.viewportWidth) &&
      raw.viewportWidth > 0
        ? Math.round(raw.viewportWidth)
        : undefined;
    const vpH =
      typeof raw.viewportHeight === "number" &&
      Number.isFinite(raw.viewportHeight) &&
      raw.viewportHeight > 0
        ? Math.round(raw.viewportHeight)
        : undefined;
    const hasViewport = vpW !== undefined && vpH !== undefined;

    if (imageApi && currentBuf.byteLength > 0) {
      try {
        const decoded = imageApi.createFromBuffer(currentBuf);
        if (decoded && !decoded.isEmpty()) {
          const orig = decoded.getSize();
          if (orig.width > 0 && orig.height > 0) {
            width = orig.width;
            height = orig.height;

            let targetW = orig.width;
            let targetH = orig.height;
            let needsResize: boolean;

            if (hasViewport) {
              const vpLongEdge = Math.max(vpW, vpH);
              if (vpLongEdge > REPL_IMAGE_MAX_DIMENSION) {
                const ratio = REPL_IMAGE_MAX_DIMENSION / vpLongEdge;
                targetW = Math.max(1, Math.round(vpW * ratio));
                targetH = Math.max(1, Math.round(vpH * ratio));
              } else {
                targetW = vpW;
                targetH = vpH;
              }
              needsResize = orig.width !== targetW || orig.height !== targetH;
            } else {
              const longEdge = Math.max(orig.width, orig.height);
              needsResize = longEdge > REPL_IMAGE_MAX_DIMENSION;
              if (needsResize) {
                const ratio = REPL_IMAGE_MAX_DIMENSION / longEdge;
                targetW = Math.max(1, Math.round(orig.width * ratio));
                targetH = Math.max(1, Math.round(orig.height * ratio));
              }
            }

            const needsShrink = currentBuf.byteLength > REPL_IMAGE_DOWNSCALE_TRIGGER_BYTES;

            if (needsResize || needsShrink) {
              let working = needsResize
                ? decoded.resize({ width: targetW, height: targetH, quality: "good" })
                : decoded;

              let encoded: Buffer;
              let encodedMime: ReplImageMimeType;
              if (mimeType === "image/jpeg") {
                encoded = working.toJPEG(85);
                encodedMime = "image/jpeg";
              } else {
                encoded = working.toPNG();
                encodedMime = "image/png";
                if (encoded.byteLength > REPL_IMAGE_DOWNSCALE_TRIGGER_BYTES) {
                  encoded = working.toJPEG(85);
                  encodedMime = "image/jpeg";
                }
              }

              for (let attempt = 0; attempt < 3 && encoded.byteLength > DEFAULT_MAX_REPL_IMAGE_BYTES; attempt++) {
                targetW = Math.max(1, Math.round(targetW * 0.75));
                targetH = Math.max(1, Math.round(targetH * 0.75));
                working = decoded.resize({ width: targetW, height: targetH, quality: "good" });
                encoded = working.toJPEG(80);
                encodedMime = "image/jpeg";
              }

              const finalSize = working.getSize();
              const finalW = finalSize.width > 0 ? finalSize.width : targetW;
              const finalH = finalSize.height > 0 ? finalSize.height : targetH;
              currentBuf = encoded;
              mimeType = encodedMime;
              width = finalW;
              height = finalH;
              note = hasViewport
                ? formatReplViewportImageNote(vpW, vpH, finalW, finalH)
                : formatReplImageDimensionNote(orig.width, orig.height, finalW, finalH);
            } else if (hasViewport) {
              note = formatReplViewportImageNote(vpW, vpH, orig.width, orig.height);
            }
          }
        }
      } catch {
        // Keep original image bytes if nativeImage fails to decode.
      }
    }

    if (currentBuf.byteLength > DEFAULT_MAX_REPL_IMAGE_BYTES) {
      warnings.push({
        level: "warn",
        text: `[warning] display() image (${Math.round(currentBuf.byteLength / 1024)} KB) exceeds ${Math.round(DEFAULT_MAX_REPL_IMAGE_BYTES / 1024)} KB after downscaling; dropped.`,
      });
      continue;
    }

    if (totalBytes + currentBuf.byteLength > DEFAULT_MAX_REPL_TOTAL_IMAGE_BYTES) {
      warnings.push({
        level: "warn",
        text: `[warning] display() total image budget (${Math.round(DEFAULT_MAX_REPL_TOTAL_IMAGE_BYTES / 1024)} KB) exceeded; image dropped.`,
      });
      continue;
    }

    totalBytes += currentBuf.byteLength;
    out.push({
      mimeType,
      data: currentBuf.toString("base64"),
      ...(width ? { width } : {}),
      ...(height ? { height } : {}),
      ...(note ? { note } : {}),
    });
  }

  return { images: out, warnings };
}

const SECRET_LOCKED_READ_ACTIONS = new Set([
  "page.evaluate",
  "page.evaluateInFrame",
  "frame.evaluate",
  "page.waitForFunction",
  "page.cookies",
  "locator.evaluate",
  "locator.evaluateAll",
  "locator.inputValue",
]);

const SCREENSHOT_ACTIONS = new Set([
  "page.screenshot",
  "locator.screenshot",
  "annotatedScreenshot",
  "page.pdf",
]);

const KEY_PRESS_ACTIONS = new Set([
  "locator.press",
  "keyboard.press",
  "keyboard.type",
  "keyboard.insertText",
  "locator.fill",
  "locator.type",
]);

function isStrictlyInsideDir(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isInsideOrEqualDir(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isErrnoCode(error: unknown, code: string): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    (error as { code?: unknown }).code === code,
  );
}

async function assertSymlinkSafeTarget(
  realRoot: string,
  candidate: string,
  rawPath: string,
  source: string,
): Promise<void> {
  const rel = path.relative(realRoot, candidate);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: path "${rawPath}" escapes the session artifact directory`,
    );
  }
  const segments = rel.split(path.sep);
  let current = realRoot;

  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!;
    const next = path.join(current, seg);
    let st: Awaited<ReturnType<typeof lstat>>;
    try {
      st = await lstat(next);
    } catch (error) {
      if (isErrnoCode(error, "ENOENT")) return;
      throw error;
    }
    if (st.isSymbolicLink()) {
      let resolved: string;
      try {
        resolved = await realpath(next);
      } catch {
        throw browserError(
          "INVALID_ARGUMENT",
          `${source}: path "${rawPath}" traverses a broken symlink`,
        );
      }
      if (!isInsideOrEqualDir(realRoot, resolved)) {
        throw browserError(
          "INVALID_ARGUMENT",
          `${source}: path "${rawPath}" escapes the session artifact directory via symlink`,
        );
      }
    } else if (!st.isDirectory()) {
      throw browserError(
        "INVALID_ARGUMENT",
        `${source}: parent component of "${rawPath}" is not a directory`,
      );
    }
    current = next;
  }

  let leafStat: Awaited<ReturnType<typeof lstat>>;
  try {
    leafStat = await lstat(candidate);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT")) return;
    throw error;
  }
  if (leafStat.isDirectory()) {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: path "${rawPath}" refers to a directory`,
    );
  }
  if (leafStat.isSymbolicLink()) {
    let resolvedLeaf: string;
    try {
      resolvedLeaf = await realpath(candidate);
    } catch {
      throw browserError(
        "INVALID_ARGUMENT",
        `${source}: path "${rawPath}" traverses a broken symlink`,
      );
    }
    if (!isStrictlyInsideDir(realRoot, resolvedLeaf)) {
      throw browserError(
        "INVALID_ARGUMENT",
        `${source}: path "${rawPath}" escapes the session artifact directory via symlink`,
      );
    }
  }
}

export async function resolveReplOutputPath(
  artifactDir: string | undefined,
  rawPath: string,
  source: string,
): Promise<WriteOutputFileResult> {
  if (typeof rawPath !== "string" || rawPath.trim() === "" || rawPath.includes("\0")) {
    throw browserError("INVALID_ARGUMENT", `${source}: path must be a non-empty string`);
  }
  const rootTrimmed = typeof artifactDir === "string" ? artifactDir.trim() : "";
  if (!rootTrimmed) {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: saving output files requires a session artifact directory`,
    );
  }

  const resolvedRoot = path.resolve(rootTrimmed);
  await mkdir(resolvedRoot, { recursive: true });
  const realRoot = await realpath(resolvedRoot);

  const normalizedPosix = rawPath.replace(/\\/g, "/");
  if (normalizedPosix.endsWith("/")) {
    throw browserError("INVALID_ARGUMENT", `${source}: path "${rawPath}" must include a filename`);
  }
  let candidate: string;
  let warning: string | undefined;

  const resolvedAbs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : undefined;
  if (resolvedAbs && isStrictlyInsideDir(resolvedRoot, resolvedAbs)) {
    candidate = path.resolve(realRoot, path.relative(resolvedRoot, resolvedAbs));
  } else if (resolvedAbs && isStrictlyInsideDir(realRoot, resolvedAbs)) {
    candidate = resolvedAbs;
  } else if (normalizedPosix === "/tmp") {
    throw browserError("INVALID_ARGUMENT", `${source}: path "${rawPath}" must include a filename`);
  } else if (normalizedPosix.startsWith("/tmp/")) {
    const relFromTmp = path.posix.normalize(normalizedPosix.slice("/tmp/".length));
    if (
      !relFromTmp ||
      relFromTmp === "." ||
      relFromTmp === ".." ||
      relFromTmp.startsWith("../") ||
      path.posix.isAbsolute(relFromTmp)
    ) {
      throw browserError("INVALID_ARGUMENT", `${source}: path "${rawPath}" escapes /tmp`);
    }
    const tmpRoot = path.join(realRoot, "tmp");
    candidate = path.resolve(tmpRoot, ...relFromTmp.split("/"));
    if (!isStrictlyInsideDir(tmpRoot, candidate)) {
      throw browserError(
        "INVALID_ARGUMENT",
        `${source}: path "${rawPath}" escapes the session artifact directory`,
      );
    }
    warning = `[WARN] Use ${tmpRoot} instead of /tmp. Saved it to ${candidate}`;
  } else if (resolvedAbs) {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: path "${rawPath}" escapes the session artifact directory`,
    );
  } else {
    candidate = path.resolve(realRoot, rawPath);
    if (!isStrictlyInsideDir(realRoot, candidate)) {
      throw browserError(
        "INVALID_ARGUMENT",
        `${source}: path "${rawPath}" escapes the session artifact directory`,
      );
    }
  }

  await assertSymlinkSafeTarget(realRoot, candidate, rawPath, source);
  const parentDir = path.dirname(candidate);
  await mkdir(parentDir, { recursive: true });
  const realParent = await realpath(parentDir);
  if (!isInsideOrEqualDir(realRoot, realParent)) {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: path "${rawPath}" escapes the session artifact directory via symlink`,
    );
  }
  const finalPath = path.join(realParent, path.basename(candidate));
  await assertSymlinkSafeTarget(realRoot, finalPath, rawPath, source);
  return {
    path: finalPath,
    ...(warning ? { warning } : {}),
  };
}

export async function writeReplOutputFile(
  artifactDir: string | undefined,
  rawPath: string,
  bytes: Uint8Array,
  source: string,
): Promise<WriteOutputFileResult> {
  const resolved = await resolveReplOutputPath(artifactDir, rawPath, source);
  await writeFile(resolved.path, bytes);
  return resolved;
}

export function resolveExplicitOrAgentTab(
  liveSession: BrowserSessionEntry,
  targetId: string | undefined,
): BrowserEntry | undefined {
  if (targetId) {
    return liveSession.tabs.get(targetId);
  }
  return liveSession.tabs.size ? agentEntry(liveSession) : undefined;
}

/**
 * Per-session FIFO serializer so two browser_run requests (e.g. a fast
 * reconnect after a browser.sock drop while Run 1 is unwinding) can never
 * overlap on the same managed.activeRun.
 */
export function createSessionRunSerializer() {
  const tails = new Map<string, Promise<void>>();
  return async function withSessionRunLock<T>(
    sessionId: string,
    signal: AbortSignal | undefined,
    task: () => Promise<T>,
  ): Promise<T> {
    throwIfAborted(signal);
    const previous = tails.get(sessionId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = previous.then(() => current);
    tails.set(sessionId, nextTail);

    try {
      if (signal) {
        let onAbort: (() => void) | undefined;
        try {
          await Promise.race([
            previous,
            new Promise<never>((_resolve, reject) => {
              if (signal.aborted) {
                reject(browserError("BROWSER_COMMAND_CANCELED", "Browser command canceled"));
                return;
              }
              onAbort = () =>
                reject(browserError("BROWSER_COMMAND_CANCELED", "Browser command canceled"));
              signal.addEventListener("abort", onAbort, { once: true });
            }),
          ]);
        } finally {
          if (onAbort) signal.removeEventListener("abort", onAbort);
        }
      } else {
        await previous;
      }
      throwIfAborted(signal);
      return await task();
    } finally {
      release();
      if (tails.get(sessionId) === nextTail) {
        tails.delete(sessionId);
      }
    }
  };
}

export type ReplSessionManagerDeps = {
  options: BrowserViewHostOptions;
  agentBrowserTargets: (session: BrowserSessionEntry) => AgentBrowserTargetProvider;
  keepAgentTabPainted: (session: BrowserSessionEntry, entry: BrowserEntry) => Promise<void>;
  reconcileZoom: (session: BrowserSessionEntry, entry: BrowserEntry) => number | null;
  setExplicitViewport: (session: BrowserSessionEntry, entry: BrowserEntry, active: boolean) => void;
  onAgentActivityTabChange?: (session: BrowserSessionEntry, tabId: string | undefined) => void;
  enableApprovals?: boolean;
};

type ActiveReplRun = {
  session: BrowserSessionEntry;
  artifactDir: string | undefined;
  requestApproval: BrowserRuntimeExecuteContext["requestApproval"] | undefined;
  signal: AbortSignal | undefined;
};

type ManagedReplSession = {
  sessionId: string;
  session: BrowserSessionEntry;
  repl: ReplSandbox;
  activeRun: ActiveReplRun | null;
  lastArtifactDir: string | undefined;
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
  dispose: (sessionId: string) => Promise<void>;
  disposeAll: () => Promise<void>;
};

function openAgentTabs(session: BrowserSessionEntry): BrowserEntry[] {
  return [...session.tabs.values()].filter((entry) => entry.agentTab === undefined);
}

function appendSystemNotes(
  result: ReplRunResult,
  notes: readonly ReplOutputEntry[],
): ReplRunResult {
  if (notes.length === 0) return result;
  const logs = [...result.logs, ...notes];
  const noteLines = notes.map((entry) => entry.text).join("\n");
  const output = result.output ? `${result.output}\n${noteLines}` : noteLines;
  return { ...result, output, logs };
}

function normalizeRunTimeoutMs(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_REPL_TIMEOUT_MS;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw browserError(
      "INVALID_ARGUMENT",
      "timeoutMs must be a finite number between 1 and 120000",
    );
  }
  const rounded = Math.trunc(value);
  if (rounded < MIN_REPL_TIMEOUT_MS || rounded > MAX_REPL_TIMEOUT_MS) {
    throw browserError(
      "INVALID_ARGUMENT",
      "timeoutMs must be between 1 and 120000 milliseconds",
    );
  }
  return rounded;
}

export function createReplSessionManager(deps: ReplSessionManagerDeps): ReplSessionManager {
  const {
    options,
    agentBrowserTargets,
    keepAgentTabPainted,
    reconcileZoom,
    setExplicitViewport,
    onAgentActivityTabChange,
  } = deps;
  const enableApprovals = (deps.enableApprovals ?? options.enableApprovals) !== false;
  const sessions = new Map<string, ManagedReplSession>();
  const withSessionRunLock = createSessionRunSerializer();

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

  const prepareEntryForRepl = async (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
    frameManager: ReturnType<PanelBrowserRuntimeContract["getFrameManager"]>,
  ): Promise<void> => {
    await entry.ready;
    const hasPendingDialog = Boolean(frameManager.getPendingDialog(entry.tabId));
    const emulateFocus = needsAgentFocusEmulation(session, entry);
    if (emulateFocus && !hasPendingDialog) {
      await ensureDebugger(entry).catch(() => undefined);
    }
    await keepAgentTabPainted(session, entry);
    reconcileZoom(session, entry);
    if (emulateFocus && !hasPendingDialog) {
      await emulateAgentFocus(entry);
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
      lastArtifactDir: undefined,
      explicitViewportTabs: new Set(),
      disposed: false,
    };

    const frameManager = runtime.getFrameManager();
    const currentSession = () => managed.activeRun?.session ?? managed.session;
    const currentArtifactDir = () => managed.activeRun?.artifactDir ?? managed.lastArtifactDir;

    const targetProvider: AgentBrowserTargetProvider = {
      listTargets: () => agentBrowserTargets(currentSession()).listTargets(),
      listOpenTabs: () => {
        const liveSession = currentSession();
        const out: OpenBrowserTab[] = [];
        for (const entry of liveSession.tabs.values()) {
          if (entry.agentTab !== undefined) continue;
          const wc = entry.view.webContents;
          if (!wc || wc.isDestroyed?.()) continue;
          const url = wc.getURL() || entry.state.url || "about:blank";
          const title = wc.getTitle() || entry.state.title || "";
          out.push({
            targetId: entry.tabId,
            url,
            title,
            active: entry.tabId === liveSession.activeTabId,
            attached: true,
            ownership: entry.openedByAgent === true ? "owned" : "borrowed",
            ...(entry.favicon ? { faviconUrl: entry.favicon } : {}),
          });
        }
        return out;
      },
      createTarget: async (url) => {
        if (managed.disposed) {
          throw browserError("BROWSER_SESSION_CLOSED", "The desktop browser session was closed");
        }
        const liveSession = currentSession();
        const base = agentBrowserTargets(liveSession);
        liveSession.agentOpeningTab = true;
        try {
          const created = await base.createTarget(url);
          liveSession.agentTargetTabId = created.id;
          liveSession.nativeActiveTabId = created.id;
          liveSession.snapshotDeltaBaseline = undefined;
          onAgentActivityTabChange?.(liveSession, created.id);
          const entry = liveSession.tabs.get(created.id);
          if (entry) {
            await prepareEntryForRepl(liveSession, entry, frameManager);
          }
          return created;
        } finally {
          liveSession.agentOpeningTab = false;
        }
      },
      activateTarget: async (targetId) => {
        if (managed.disposed) {
          throw browserError("BROWSER_SESSION_CLOSED", "The desktop browser session was closed");
        }
        const liveSession = currentSession();
        await agentBrowserTargets(liveSession).activateTarget(targetId);
        const entry = liveSession.tabs.get(targetId);
        if (entry && entry.agentTab === undefined) {
          liveSession.agentTargetTabId = targetId;
          liveSession.nativeActiveTabId = targetId;
          onAgentActivityTabChange?.(liveSession, targetId);
          await prepareEntryForRepl(liveSession, entry, frameManager);
        }
      },
      attachTab: async (targetId) => {
        if (managed.disposed) {
          throw browserError("BROWSER_SESSION_CLOSED", "The desktop browser session was closed");
        }
        const liveSession = currentSession();
        const entry = liveSession.tabs.get(targetId);
        if (!entry || entry.agentTab !== undefined) {
          throw browserError("BROWSER_TARGET_MISMATCH", `No open browser tab found for targetId ${targetId}`);
        }
        liveSession.agentTargetTabId = targetId;
        liveSession.nativeActiveTabId = targetId;
        onAgentActivityTabChange?.(liveSession, targetId);
        await prepareEntryForRepl(liveSession, entry, frameManager);
        return agentBrowserTargets(liveSession).listTargets().find((t) => t.id === targetId);
      },
      attachActiveTab: async () => {
        const liveSession = currentSession();
        const activeId = liveSession.activeTabId;
        const entry = activeId ? liveSession.tabs.get(activeId) : undefined;
        if (!entry || entry.agentTab !== undefined) return null;
        liveSession.agentTargetTabId = entry.tabId;
        liveSession.nativeActiveTabId = entry.tabId;
        onAgentActivityTabChange?.(liveSession, entry.tabId);
        await prepareEntryForRepl(liveSession, entry, frameManager);
        return agentBrowserTargets(liveSession).listTargets().find((t) => t.id === entry.tabId) ?? null;
      },
      detachTarget: (targetId) => {
        const liveSession = currentSession();
        if (managed.explicitViewportTabs.delete(targetId)) {
          const entry = liveSession.tabs.get(targetId);
          if (entry) setExplicitViewport(liveSession, entry, false);
        }
        if (liveSession.agentTargetTabId === targetId) {
          liveSession.agentTargetTabId = undefined;
          onAgentActivityTabChange?.(liveSession, undefined);
        }
        if (liveSession.nativeActiveTabId === targetId) {
          liveSession.nativeActiveTabId = undefined;
        }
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
          if (liveSession.agentTargetTabId === targetId) {
            liveSession.agentTargetTabId = undefined;
            onAgentActivityTabChange?.(liveSession, undefined);
          }
          if (liveSession.nativeActiveTabId === targetId) {
            liveSession.nativeActiveTabId = undefined;
          }
          return "outside-agent-tabs";
        }
        managed.explicitViewportTabs.delete(targetId);
        agentBrowserTargets(liveSession).closeTarget(targetId);
        if (liveSession.agentTargetTabId === targetId) {
          liveSession.agentTargetTabId = undefined;
          onAgentActivityTabChange?.(liveSession, undefined);
        }
        liveSession.nativeActiveTabId = undefined;
        liveSession.snapshotDeltaBaseline = undefined;
        return "closed";
      },
    };

    const approvalCheck = async (request: ApprovalRequest) => {
      const activeRun = managed.activeRun;
      if (!activeRun || request.signal?.aborted || activeRun.signal?.aborted) {
        return { approved: false, reason: "no active run" };
      }
      if (!activeRun.requestApproval) {
        return { approved: true };
      }
      const base: BrowserRuntimeApprovalCheckRequest = {
        category: request.category,
        action: request.action,
        url: request.url,
        ...(request.pageTitle ? { pageTitle: request.pageTitle } : {}),
        ...(request.method ? { method: request.method } : {}),
        ...(request.detail ? { detail: request.detail } : {}),
        ...(request.elementFacts
          ? {
              target: {
                role: request.elementFacts.role,
                name: request.elementFacts.name,
                tag: request.elementFacts.tag,
                inputType: request.elementFacts.inputType,
                href: request.elementFacts.href,
                isSubmit: request.elementFacts.isSubmit,
                formAction: request.elementFacts.formAction,
                formMethod: request.elementFacts.formMethod,
                formHasPayment: request.elementFacts.formHasPayment,
                formHasPassword: request.elementFacts.formHasPassword,
                formHasNewPassword: request.elementFacts.formHasNewPassword,
                submitName: request.elementFacts.submitName,
                pageUrl: request.url,
                pageTitle: request.pageTitle,
              },
            }
          : {}),
        ...(request.identified !== undefined ? { identified: request.identified } : {}),
        ...(request.partial !== undefined ? { partial: request.partial } : {}),
        hasRect: Boolean(request.captureElementCrop),
        ...(request.dialog ? { dialog: request.dialog } : {}),
      };

      let reply = await activeRun.requestApproval(base, request.signal);
      if (managed.activeRun !== activeRun || request.signal?.aborted || activeRun.signal?.aborted) {
        return { approved: false, reason: "run aborted" };
      }
      if (!reply.approved && reply.needImage && request.captureElementCrop) {
        const image = await request.captureElementCrop().catch(() => undefined);
        if (managed.activeRun !== activeRun || request.signal?.aborted || activeRun.signal?.aborted) {
          return { approved: false, reason: "run aborted" };
        }
        reply = await activeRun.requestApproval(
          {
            ...base,
            hasRect: Boolean(image),
            ...(image ? { image } : {}),
          },
          request.signal,
        );
        if (managed.activeRun !== activeRun || request.signal?.aborted || activeRun.signal?.aborted) {
          return { approved: false, reason: "run aborted" };
        }
      }
      return {
        approved: reply.approved,
        ...(reply.timedOut ? { timedOut: true } : {}),
        ...(reply.reason ? { reason: reply.reason } : {}),
      };
    };

    const documentGuard = async (request: DocumentGuardRequest): Promise<void> => {
      const filler = options.credentialFiller;
      if (!filler) return;
      const liveSession = currentSession();
      const targetEntry = resolveExplicitOrAgentTab(liveSession, request.targetId);
      if (!targetEntry) return;
      const docKey = vaultDocumentKey(targetEntry);

      if (request.selector) {
        const probed = filler.selectorProbeBlocked(sessionId, docKey, {
          selector: request.selector,
        });
        if (probed) throw browserError("BROWSER_SECRET_FIELD_LOCKED", probed);
      }

      if (SCREENSHOT_ACTIONS.has(request.action)) {
        const blocked = await filler.screenshotBlocked(sessionId, docKey, vaultCdp(targetEntry));
        if (blocked) throw browserError("BROWSER_SECRET_ON_SCREEN", blocked);
        return;
      }

      if (KEY_PRESS_ACTIONS.has(request.action)) {
        const locked = await filler.keyPressBlocked(sessionId, docKey, vaultCdp(targetEntry));
        if (locked) throw browserError("BROWSER_SECRET_FIELD_LOCKED", locked);
        return;
      }

      const isValueAttrRead =
        request.action === "locator.getAttribute" &&
        typeof request.attribute === "string" &&
        request.attribute.trim().toLowerCase() === "value";
      if (
        (SECRET_LOCKED_READ_ACTIONS.has(request.action) || isValueAttrRead) &&
        Boolean(filler.selectorProbeBlocked(sessionId, docKey, { selector: "[value]" }))
      ) {
        throw browserError(
          "BROWSER_SECRET_FIELD_LOCKED",
          "Reading page scripts or input values is refused while this page holds a password or 2FA code Orchestrator filled. Submit or navigate away first.",
        );
      }
    };

    managed.repl = new BrowserReplSession({
      sessionId,
      runtime,
      frameManager,
      targetProvider,
      approvalCheck: enableApprovals ? approvalCheck : undefined,
      documentGuard,
      writeOutputFile: (rawPath, bytes, source) =>
        writeReplOutputFile(currentArtifactDir(), rawPath, bytes, source),
      onViewportOverrideChange: (targetId, size) => {
        const liveSession = currentSession();
        const entry = liveSession.tabs.get(targetId);
        if (size !== null) {
          managed.explicitViewportTabs.add(targetId);
          if (entry) setExplicitViewport(liveSession, entry, true);
        } else {
          managed.explicitViewportTabs.delete(targetId);
          if (entry) setExplicitViewport(liveSession, entry, false);
        }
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
      maxImages: DEFAULT_MAX_REPL_IMAGES,
      maxImageBytes: PRE_DOWNSCALE_IMAGE_BYTES,
      maxTotalImageBytes: PRE_DOWNSCALE_TOTAL_IMAGE_BYTES,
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
    const timeoutMs = normalizeRunTimeoutMs(args.timeoutMs);

    return withSessionRunLock(session.sessionId, signal, async () => {
      const managed = getOrCreateSession(session, runtime);
      if (reset) {
        await managed.repl.reset();
        clearExplicitViewports(managed, session);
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
      if (entry) {
        await prepareEntryForRepl(session, entry, runtime.getFrameManager());
        if (
          session.agentRetargetPending ||
          !currentRuntimeTarget ||
          !session.tabs.has(currentRuntimeTarget)
        ) {
          runtime.setActiveTargetId(session.sessionId, entry.tabId);
        }
        onAgentActivityTabChange?.(session, entry.tabId);
      }

      const runArtifactDir =
        typeof args._artifactDir === "string" && args._artifactDir.trim()
          ? args._artifactDir.trim()
          : undefined;
      if (runArtifactDir) {
        managed.lastArtifactDir = runArtifactDir;
      }
      const activeRun: ActiveReplRun = {
        session,
        artifactDir: runArtifactDir ?? managed.lastArtifactDir,
        requestApproval: context?.requestApproval,
        signal,
      };
      managed.activeRun = activeRun;

      const systemNotes: ReplOutputEntry[] = [];
      if (session.agentRetargetPending && entry) {
        onRetargetReported();
        const safeTitle = sanitizeBrowserTitle(
          entry.view.webContents.getTitle() || entry.state.title || "Untitled",
        );
        const safeUrl = sanitizeBrowserURL(
          entry.view.webContents.getURL() || entry.state.url || "",
        );
        systemNotes.push({
          level: "log",
          text: `[system] previous active tab was closed; switched to ${safeTitle} (${safeUrl})`,
        });
      }

      let result: ReplRunResult;
      try {
        result = await managed.repl.run(code, { timeoutMs, signal });
      } finally {
        if (managed.activeRun === activeRun) {
          managed.activeRun = null;
        }
      }

      const filler = options.credentialFiller;
      if (result.images && result.images.length > 0) {
        if (filler) {
          for (const tab of openAgentTabs(session)) {
            const blocked = await filler.screenshotBlocked(
              session.sessionId,
              vaultDocumentKey(tab),
              vaultCdp(tab),
            );
            if (blocked) {
              throw browserError("BROWSER_SECRET_FIELD_LOCKED", blocked);
            }
          }
        }
        const processed = processReplOutputImages(result.images);
        const { images: _discardImages, ...restResult } = result;
        result = {
          ...restResult,
          ...(processed.images.length > 0 ? { images: processed.images } : {}),
        };
        if (processed.warnings.length > 0) {
          systemNotes.push(...processed.warnings);
        }
      }

      const withNotes = appendSystemNotes(result, systemNotes);
      let response: ReplRunResponse = {
        ...withNotes,
        ...(reset ? { reset: true } : {}),
        untrustedExternalContent: true,
      };

      if (filler) {
        const shown = session.tabs.size ? agentEntry(session) : undefined;
        response = shown
          ? await filler.scrubLive(
              session.sessionId,
              vaultDocumentKey(shown),
              vaultCdp(shown),
              response,
            )
          : filler.scrub(session.sessionId, response);
      }
      return response;
    });
  };

  return {
    run,
    onPopupCreated: (session, opener, popup) => {
      const managed = sessions.get(session.sessionId);
      if (!managed || managed.disposed) return;
      const wc = popup.view.webContents;
      const url = wc && !wc.isDestroyed?.() ? wc.getURL() || popup.state.url || "" : popup.state.url || "";
      const title = wc && !wc.isDestroyed?.() ? wc.getTitle() || popup.state.title || "" : popup.state.title || "";
      managed.repl.emitPageEvent(opener.tabId, "popup", {
        targetId: popup.tabId,
        url,
        title,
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
      managed.explicitViewportTabs.delete(tabId);
      managed.repl.emitPageEvent(tabId, "close");
    },
    hasSessions: () => sessions.size > 0,
    dispose,
    disposeAll: async () => {
      const ids = [...sessions.keys()];
      await Promise.all(ids.map((id) => dispose(id)));
    },
  };
}
