import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, realpathSync } from "node:fs";
import { copyFile, lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { nativeImage } from "electron";
import { PanelBrowserRuntime } from "@ao/browser-engine-optional/cdp";
import {
  BrowserReplSession,
  DEFAULT_MAX_REPL_IMAGE_BYTES,
  DEFAULT_MAX_REPL_IMAGES,
  DEFAULT_MAX_REPL_TOTAL_IMAGE_BYTES,
} from "@ao/browser-engine-optional/repl";
import type {
  AgentBrowserTargetProvider,
  ApprovalRequest,
  DocumentGuardRequest,
  DownloadBridge,
  OpenBrowserTab,
  PageEventName,
  PanelBrowserRuntime as PanelBrowserRuntimeContract,
  ReplImageMimeType,
  ReplOutputEntry,
  ReplOutputImage,
  ReplRunResult,
  ReplSandbox,
  VaultBridgeRequest,
  WriteOutputFileResult,
} from "./engine-contract";
import {
  sanitizeBrowserTitle,
  sanitizeBrowserURL,
} from "../../shared/browser-sanitize";
import type {
  BrowserRuntimeApprovalCheckRequest,
  BrowserRuntimeExecuteContext,
} from "../browser-runtime-link";
import type { VaultField } from "../browser-vault-store";
import { ensureDebugger } from "./network-capture";
import type {
  BrowserEntry,
  BrowserSessionEntry,
  BrowserViewHostOptions,
} from "./types";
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

export function isBrowserEngineAvailable(): boolean {
  return (
    (PanelBrowserRuntime as { isEngineStub?: boolean }).isEngineStub !== true &&
    (BrowserReplSession as { isEngineStub?: boolean }).isEngineStub !== true
  );
}

export const REPL_RUN_POPUP_GRACE_MS = 2_000;
export const OPEN_TAB_WARNING_THRESHOLD = 5;
export const REPL_IMAGE_MAX_DIMENSION = 1600;
export const REPL_IMAGE_DOWNSCALE_TRIGGER_BYTES = Math.floor(1.5 * 1024 * 1024);
export const MIN_STABLE_AI_TAB_VIEWPORT = { width: 960, height: 540 } as const;
export const AUTO_DESKTOP_FIT_TARGET_WIDTH = 1280;
export const AUTO_DESKTOP_FIT_MIN_ZOOM = 0.25;
const PRE_DOWNSCALE_IMAGE_BYTES = 16 * 1024 * 1024;
const PRE_DOWNSCALE_TOTAL_IMAGE_BYTES = 32 * 1024 * 1024;
const DEFAULT_REPL_TIMEOUT_MS = 120_000;
const MIN_REPL_TIMEOUT_MS = 1;
const MAX_REPL_TIMEOUT_MS = 120_000;

export function computeAutoDesktopFitZoom(panelWidth: number): number | null {
  if (
    !Number.isFinite(panelWidth) ||
    panelWidth <= 0 ||
    panelWidth >= MIN_STABLE_AI_TAB_VIEWPORT.width
  ) {
    return null;
  }
  return Math.min(
    1,
    Math.max(AUTO_DESKTOP_FIT_MIN_ZOOM, panelWidth / AUTO_DESKTOP_FIT_TARGET_WIDTH),
  );
}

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
              // Full-viewport captures: normalize to 1:1 CSS viewport pixels
              // (capped by REPL_IMAGE_MAX_DIMENSION) so image (x, y) aligns
              // directly with page.mouse.click(x, y).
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
                ? decoded.resize({
                    width: targetW,
                    height: targetH,
                    quality: "good",
                  })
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

              // If still over the per-image cap, step dimensions down proportionally.
              for (let attempt = 0; attempt < 3 && encoded.byteLength > DEFAULT_MAX_REPL_IMAGE_BYTES; attempt++) {
                targetW = Math.max(1, Math.round(targetW * 0.75));
                targetH = Math.max(1, Math.round(targetH * 0.75));
                working = decoded.resize({
                  width: targetW,
                  height: targetH,
                  quality: "good",
                });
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
        // Fall through with the validated raw bytes if nativeImage fails to decode.
      }
    }

    if (hasViewport && note === undefined && width !== undefined && height !== undefined) {
      note = formatReplViewportImageNote(vpW, vpH, width, height);
    }

    if (currentBuf.byteLength > DEFAULT_MAX_REPL_IMAGE_BYTES) {
      warnings.push({
        level: "warn",
        text: `[warning] display() image exceeds the ${DEFAULT_MAX_REPL_IMAGE_BYTES}-byte limit after downscaling and was dropped.`,
      });
      continue;
    }
    if (totalBytes + currentBuf.byteLength > DEFAULT_MAX_REPL_TOTAL_IMAGE_BYTES) {
      warnings.push({
        level: "warn",
        text: `[warning] display() total image size exceeds the ${DEFAULT_MAX_REPL_TOTAL_IMAGE_BYTES}-byte limit; additional image dropped.`,
      });
      continue;
    }

    out.push({
      mimeType,
      data: currentBuf.toString("base64"),
      ...(width !== undefined ? { width } : {}),
      ...(height !== undefined ? { height } : {}),
      ...(note ? { note } : {}),
    });
    totalBytes += currentBuf.byteLength;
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
      if (isErrnoCode(error, "ENOENT")) {
        // Remaining parent directories do not exist yet; safe to create.
        return;
      }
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
        `${source}: path "${rawPath}" is a broken symlink`,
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
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: path must be a non-empty string`,
    );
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
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: path "${rawPath}" must include a filename`,
    );
  }
  let candidate: string;
  let warning: string | undefined;

  const resolvedAbs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : undefined;
  if (resolvedAbs && isStrictlyInsideDir(resolvedRoot, resolvedAbs)) {
    candidate = path.resolve(realRoot, path.relative(resolvedRoot, resolvedAbs));
  } else if (resolvedAbs && isStrictlyInsideDir(realRoot, resolvedAbs)) {
    candidate = resolvedAbs;
  } else if (normalizedPosix === "/tmp") {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: path "${rawPath}" must include a filename`,
    );
  } else if (normalizedPosix.startsWith("/tmp/")) {
    const relFromTmp = path.posix.normalize(normalizedPosix.slice("/tmp/".length));
    if (
      !relFromTmp ||
      relFromTmp === "." ||
      relFromTmp === ".." ||
      relFromTmp.startsWith("../") ||
      path.posix.isAbsolute(relFromTmp)
    ) {
      throw browserError(
        "INVALID_ARGUMENT",
        `${source}: path "${rawPath}" escapes /tmp`,
      );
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

export async function resolveReplInputFilePath(
  artifactDir: string | undefined,
  rawPath: string,
  source = "setInputFiles",
): Promise<string> {
  if (typeof rawPath !== "string" || rawPath.trim() === "" || rawPath.includes("\0")) {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: path must be a non-empty string`,
    );
  }
  const rootTrimmed = typeof artifactDir === "string" ? artifactDir.trim() : "";
  if (!rootTrimmed) {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: uploading files requires a session artifact directory`,
    );
  }

  const resolvedRoot = path.resolve(rootTrimmed);
  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: session artifact directory does not exist`,
    );
  }

  const normalizedPosix = rawPath.replace(/\\/g, "/");
  if (normalizedPosix.endsWith("/")) {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: path "${rawPath}" must include a filename`,
    );
  }

  let candidate: string;
  const resolvedAbs = path.isAbsolute(rawPath) ? path.resolve(rawPath) : undefined;
  if (resolvedAbs && isStrictlyInsideDir(resolvedRoot, resolvedAbs)) {
    candidate = path.resolve(realRoot, path.relative(resolvedRoot, resolvedAbs));
  } else if (resolvedAbs && isStrictlyInsideDir(realRoot, resolvedAbs)) {
    candidate = resolvedAbs;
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
  let realTarget: string;
  try {
    realTarget = await realpath(candidate);
  } catch {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: file "${rawPath}" does not exist in the session artifact directory`,
    );
  }
  if (!isStrictlyInsideDir(realRoot, realTarget)) {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: path "${rawPath}" escapes the session artifact directory via symlink`,
    );
  }
  const targetStat = await lstat(realTarget);
  if (!targetStat.isFile()) {
    throw browserError(
      "INVALID_ARGUMENT",
      `${source}: path "${rawPath}" must refer to a regular file`,
    );
  }
  return realTarget;
}

export function prepareStagedDownloadPath(
  artifactDir: string,
  guid: string,
  suggestedFilename: string,
): { stageDir: string; stagePath: string } {
  const resolvedRoot = path.resolve(artifactDir);
  mkdirSync(resolvedRoot, { recursive: true });
  const realRoot = realpathSync(resolvedRoot);

  const downloadsRoot = path.join(realRoot, ".downloads");
  try {
    const existing = lstatSync(downloadsRoot);
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw browserError("INVALID_ARGUMENT", ".downloads is not a real directory");
    }
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
    mkdirSync(downloadsRoot, { recursive: true });
  }
  const realDownloadsRoot = realpathSync(downloadsRoot);
  if (!isStrictlyInsideDir(realRoot, realDownloadsRoot)) {
    throw browserError("INVALID_ARGUMENT", ".downloads escapes the session artifact directory");
  }

  const rawStageDir = path.join(realDownloadsRoot, guid);
  mkdirSync(rawStageDir, { recursive: true });
  const stageStat = lstatSync(rawStageDir);
  if (stageStat.isSymbolicLink() || !stageStat.isDirectory()) {
    throw browserError("INVALID_ARGUMENT", "download staging directory is not a real directory");
  }
  const realStageDir = realpathSync(rawStageDir);
  if (!isStrictlyInsideDir(realDownloadsRoot, realStageDir)) {
    throw browserError("INVALID_ARGUMENT", "download staging directory escapes the session artifact directory");
  }

  const stagePath = path.join(realStageDir, suggestedFilename);
  if (!isStrictlyInsideDir(realStageDir, stagePath)) {
    throw browserError("INVALID_ARGUMENT", "download staging file escapes its staging directory");
  }
  try {
    if (lstatSync(stagePath).isSymbolicLink()) {
      throw browserError("INVALID_ARGUMENT", "download staging file is a symlink");
    }
  } catch (error) {
    if (!isErrnoCode(error, "ENOENT")) throw error;
  }

  return { stageDir: realStageDir, stagePath };
}

export async function writeReplOutputFile(
  artifactDir: string | undefined,
  rawPath: string,
  bytes: Uint8Array,
  source: string,
): Promise<WriteOutputFileResult> {
  const dest = await resolveReplOutputPath(artifactDir, rawPath, source);
  await writeFile(dest.path, bytes);
  return dest;
}

function safeDownloadFilename(value: string): string {
  const base = path.basename(String(value ?? "").trim()).replace(/[\0/\\]/g, "_").replace(/[. ]+$/u, "");
  return base && base !== "." && base !== ".." ? base : "download";
}

function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal);
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(browserError("BROWSER_COMMAND_CANCELED", "Browser command canceled"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener("abort", onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

const SCREENSHOT_ACTIONS = new Set([
  "page.screenshot",
  "page.annotatedScreenshot",
  "page.pdf",
  "locator.screenshot",
  "screenshot",
]);

const KEY_PRESS_ACTIONS = new Set([
  "keyboard.press",
  "locator.press",
  "press",
]);

const REF_SELECTOR_PATTERN = /^@?(?:f\d+)?e\d+$/i;

export function isPlaceholderPopupUrl(url: string | undefined): boolean {
  const trimmed = (url ?? "").trim().toLowerCase();
  return (
    trimmed === "" ||
    trimmed === "about:blank" ||
    trimmed.startsWith("about:blank#") ||
    trimmed.startsWith("about:blank?") ||
    trimmed === "about:srcdoc"
  );
}

/**
 * Resolve the target tab for a REPL host callback (documentGuard / vaultBridge).
 * When an explicit targetId is provided, only that exact tab may match — a
 * closed/stale targetId returns undefined instead of falling back to another
 * tab. The agent-tab fallback applies only when no targetId was specified.
 */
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
 * Determine whether a newly opened popup belongs to the REPL run's opener tab
 * and is eligible for REPL settlement/steering/blank-popup cleanup.
 * Popups opened by the user from unrelated tabs are always excluded, even while
 * a REPL run is active on another tab.
 */
export function shouldTrackReplPopup(input: {
  fromAgent: boolean;
  agentTargetTabId: string | undefined;
  openerTabId: string;
}): boolean {
  return input.fromAgent || input.agentTargetTabId === input.openerTabId;
}

/**
 * Bound an async host evaluation (such as Electron's webContents.executeJavaScript,
 * which may defer while a page is still loading) by an absolute deadline and
 * optional cancellation signal.
 */
export async function evaluateWithDeadline<T>(
  fn: () => Promise<T>,
  deadlineMs: number,
  signal?: AbortSignal,
): Promise<{ timedOut: true } | { timedOut: false; value: T | undefined }> {
  if (signal?.aborted) return { timedOut: true };
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return { timedOut: true };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  try {
    const racers: Array<
      Promise<{ timedOut: true } | { timedOut: false; value: T | undefined }>
    > = [
      fn()
        .then((value) => ({ timedOut: false as const, value }))
        .catch(() => ({ timedOut: false as const, value: undefined })),
      new Promise<{ timedOut: true }>((resolve) => {
        timer = setTimeout(() => resolve({ timedOut: true }), remaining);
        timer.unref?.();
      }),
    ];
    if (signal) {
      racers.push(
        new Promise<{ timedOut: true }>((resolve) => {
          onAbort = () => resolve({ timedOut: true });
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      );
    }
    return await Promise.race(racers);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Sleep up to `ms` milliseconds, waking early and returning `false` if
 * `signal` is already aborted or aborts before the timer elapses.
 */
export async function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  if (signal?.aborted) return false;
  if (ms <= 0) return true;
  return await new Promise<boolean>((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Per-session FIFO serializer for `browser_run` admission so concurrent calls
 * on the same session (e.g. across a browser.sock disconnect/reconnect unwind
 * or direct callers) cannot overwrite `managed.activeRun`, `projectId`,
 * `requestApproval`, or `artifactDir`.
 */
export function createSessionRunSerializer() {
  const runLocks = new Map<string, Promise<void>>();
  return async <T>(
    sessionId: string,
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
  ): Promise<T> => {
    throwIfAborted(signal);
    const prev = runLocks.get(sessionId);
    let release!: () => void;
    const mine = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = (prev ? prev.catch(() => undefined) : Promise.resolve())
      .then(() => mine)
      .finally(() => {
        if (runLocks.get(sessionId) === tail) {
          runLocks.delete(sessionId);
        }
      });
    runLocks.set(sessionId, tail);

    if (prev) {
      try {
        await awaitWithSignal(prev.catch(() => undefined), signal);
      } catch (error) {
        release();
        throw error;
      }
    }

    try {
      throwIfAborted(signal);
      return await fn();
    } finally {
      release();
    }
  };
}

export type ReplSessionManagerDeps = {
  options: BrowserViewHostOptions;
  agentBrowserTargets: (session: BrowserSessionEntry) => AgentBrowserTargetProvider;
  queueNativeOperation: <T>(
    session: BrowserSessionEntry,
    operation: () => Promise<T>,
    signal?: AbortSignal,
  ) => Promise<T>;
  keepAgentTabPainted: (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
  ) => Promise<void>;
  closeTab: (session: BrowserSessionEntry, tabId: string) => void;
  syncAutoDesktopFit: (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
  ) => number | null;
  // Stops desktop-fitting a tab and restores the zoom it had before.
  releaseAutoDesktopFit?: (entry: BrowserEntry) => void;
  setExplicitViewport: (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
    active: boolean,
  ) => void;
  onAgentActivityTabChange?: (
    session: BrowserSessionEntry,
    tabId: string | undefined,
  ) => void;
  enableApprovals?: boolean;
  // Test seam: override BrowserReplSession instantiation without requiring the private engine.
  createSandbox?: (options: ConstructorParameters<typeof BrowserReplSession>[0]) => ReplSandbox;
};

type ActiveReplRun = {
  session: BrowserSessionEntry;
  projectId: string | undefined;
  artifactDir: string | undefined;
  requestApproval: BrowserRuntimeExecuteContext["requestApproval"] | undefined;
  signal: AbortSignal | undefined;
  engineSignal?: AbortSignal;
  openedTab: boolean;
  popupAdopted: boolean;
  popupNotices: ReplOutputEntry[];
  pendingPopups: Set<Promise<void>>;
};

function linkRunAbortSignal(parent?: AbortSignal): {
  controller: AbortController;
  dispose: () => void;
} {
  const controller = new AbortController();
  if (!parent) {
    return { controller, dispose: () => {} };
  }
  if (parent.aborted) {
    controller.abort(parent.reason);
    return { controller, dispose: () => {} };
  }
  const onAbort = () => controller.abort(parent.reason);
  parent.addEventListener("abort", onAbort, { once: true });
  return {
    controller,
    dispose: () => parent.removeEventListener("abort", onAbort),
  };
}

function combineRunSignals(
  requestSignal: AbortSignal | undefined,
  runSignal: AbortSignal | undefined,
): AbortSignal | undefined {
  if (requestSignal && runSignal && requestSignal !== runSignal) {
    return AbortSignal.any([requestSignal, runSignal]);
  }
  return requestSignal ?? runSignal;
}

export type StagedDownloadOutcome =
  | { ok: true; path: string }
  | { ok: false; error: string };

export type StagedDownloadCleanupRecord = {
  stageDir: string;
  cancelItem: () => void;
  done: boolean;
  deleted: boolean;
  itemReleased: boolean;
  itemReleasedPromise: Promise<void>;
  resolveDone: (outcome: StagedDownloadOutcome) => void;
};

type StagedDownloadRecord = StagedDownloadCleanupRecord & {
  guid: string;
  stagePath: string;
  donePromise: Promise<StagedDownloadOutcome>;
  resolveItemReleased: () => void;
};

/**
 * Mark a staged download deleted, cancel it if still in flight, wait up to
 * `releaseTimeoutMs` for Electron's DownloadItem `done` event to release the
 * file handle, and remove its `.downloads/<guid>` staging directory while
 * preserving any files already copied out via `download.saveAs`.
 */
export async function cleanupStagedDownloadRecord(
  rec: StagedDownloadCleanupRecord,
  releaseTimeoutMs = 250,
): Promise<void> {
  rec.deleted = true;
  if (!rec.done) {
    rec.done = true;
    try {
      rec.cancelItem();
    } catch {
      // Item may already be finished.
    }
    rec.resolveDone({ ok: false, error: "Download canceled" });
  }
  if (!rec.itemReleased) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        rec.itemReleasedPromise,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, releaseTimeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
  await rm(rec.stageDir, { recursive: true, force: true }).catch(() => undefined);
}

/**
 * CDP methods that execute on the page's renderer main thread and hang until
 * timeout while a JavaScript modal dialog (`alert`, `confirm`, `prompt`,
 * `beforeunload`) is open. Kept as an explicit set so dialog resolution
 * (`Page.handleJavaScriptDialog`), attach/bookkeeping (`Page.enable`,
 * `DOM.enable`, `Page.getFrameTree`), and browser-process cleanup commands
 * continue working while a dialog is open.
 */
const DIALOG_BLOCKED_CDP_METHODS = new Set([
  "Runtime.evaluate",
  "Runtime.callFunctionOn",
  "Page.navigate",
  "Page.reload",
  "Page.navigateToHistoryEntry",
  "Page.captureScreenshot",
  "Page.printToPDF",
  "Page.getLayoutMetrics",
  "Page.createIsolatedWorld",
  "DOM.describeNode",
  "DOM.getContentQuads",
  "DOM.resolveNode",
  "DOM.getFrameOwner",
  "DOM.setFileInputFiles",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.dispatchTouchEvent",
  "Input.insertText",
]);

type ManagedReplSession = {
  sessionId: string;
  session: BrowserSessionEntry;
  repl: ReplSandbox;
  activeRun: ActiveReplRun | null;
  retiredRunSignals: WeakSet<AbortSignal>;
  lastArtifactDir: string | undefined;
  lastRunEndedAt: number;
  queuedNotices: ReplOutputEntry[];
  queuedPopupAdopted: boolean;
  explicitViewportTabs: Set<string>;
  downloadListeners: Set<string>;
  dialogListeners: Set<string>;
  pendingDialogRuns: Map<string, { run: ActiveReplRun | null; hasListener: boolean }>;
  dialogTrackerDisposers: Map<string, () => void>;
  tabInterceptorDisposers: Map<string, () => void>;
  stagedDownloads: Map<string, StagedDownloadRecord>;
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
    fromAgent: boolean,
    rawUrl?: string,
    windowName?: string,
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
  return {
    ...result,
    output,
    logs,
  };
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

function isVaultField(value: unknown): value is VaultField {
  return value === "username" || value === "password" || value === "totp";
}

export function createReplSessionManager(
  deps: ReplSessionManagerDeps,
): ReplSessionManager {
  const {
    options,
    agentBrowserTargets,
    queueNativeOperation,
    keepAgentTabPainted,
    syncAutoDesktopFit,
    releaseAutoDesktopFit,
    setExplicitViewport,
    onAgentActivityTabChange,
  } = deps;
  const enableApprovals = (deps.enableApprovals ?? options.enableApprovals) !== false;
  const sessions = new Map<string, ManagedReplSession>();
  const withSessionRunLock = createSessionRunSerializer();
  const popupGraceMs =
    typeof options.replPopupGraceMs === "number" &&
    Number.isFinite(options.replPopupGraceMs) &&
    options.replPopupGraceMs >= 0
      ? options.replPopupGraceMs
      : REPL_RUN_POPUP_GRACE_MS;

  const requirePanelRuntime = (): PanelBrowserRuntimeContract => {
    if (deps.createSandbox && options.agentBrowserRuntime) {
      return options.agentBrowserRuntime as unknown as PanelBrowserRuntimeContract;
    }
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
        "ao browser run requires the built-in Panel browser engine (disable AO_BROWSER_ENGINE=legacy)",
      );
    }
    return runtime;
  };

  const clearExplicitViewports = (
    managed: ManagedReplSession,
    session: BrowserSessionEntry,
  ): void => {
    for (const tabId of [...managed.explicitViewportTabs]) {
      managed.explicitViewportTabs.delete(tabId);
      const tabEntry = session.tabs.get(tabId);
      if (tabEntry) setExplicitViewport(session, tabEntry, false);
    }
  };

  // On reset or dispose, hand every tab back at the zoom it had before a run
  // desktop-fitted it; the next run fits the tabs it drives again.
  const releaseViewOverrides = (
    managed: ManagedReplSession,
    session: BrowserSessionEntry,
  ): void => {
    clearExplicitViewports(managed, session);
    if (!releaseAutoDesktopFit) return;
    for (const tabEntry of session.tabs.values()) releaseAutoDesktopFit(tabEntry);
  };

  const needsAgentFocusEmulation = (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
  ): boolean => {
    if (!isTabOnScreen(session, entry)) return true;
    const wc = entry.view.webContents as {
      isFocused?: () => boolean;
    };
    if (wc?.isFocused?.() === false) return true;
    const win = options.mainWindow as {
      isVisible?: () => boolean;
      isMinimized?: () => boolean;
      isFocused?: () => boolean;
    };
    return (
      win.isVisible?.() === false ||
      win.isMinimized?.() === true ||
      win.isFocused?.() === false
    );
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
    syncAutoDesktopFit(session, entry);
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
      retiredRunSignals: new WeakSet(),
      lastArtifactDir: undefined,
      lastRunEndedAt: 0,
      queuedNotices: [],
      queuedPopupAdopted: false,
      explicitViewportTabs: new Set(),
      downloadListeners: new Set(),
      dialogListeners: new Set(),
      pendingDialogRuns: new Map(),
      dialogTrackerDisposers: new Map(),
      tabInterceptorDisposers: new Map(),
      stagedDownloads: new Map(),
      disposed: false,
    };

    type ReplTarget = ReturnType<AgentBrowserTargetProvider["listTargets"]>[number];
    type ReplDebugger = ReplTarget["debugger"];
    const frameManager = runtime.getFrameManager();
    const wrappedDebuggers = new WeakMap<object, ReplDebugger>();

    const cleanupDialogTrackingForTab = (targetId: string): void => {
      managed.dialogListeners.delete(targetId);
      managed.pendingDialogRuns.delete(targetId);
      const disposer = managed.dialogTrackerDisposers.get(targetId);
      if (disposer) {
        managed.dialogTrackerDisposers.delete(targetId);
        disposer();
      }
    };

    const ensureDialogTracker = (
      targetId: string,
      rawDebugger: ReplDebugger,
    ): void => {
      if (managed.dialogTrackerDisposers.has(targetId)) return;
      const onMessage = (...args: unknown[]) => {
        const method = typeof args[1] === "string" ? args[1] : "";
        if (method === "Page.javascriptDialogOpening") {
          managed.pendingDialogRuns.set(targetId, {
            run: managed.activeRun,
            hasListener: managed.dialogListeners.has(targetId),
          });
        } else if (method === "Page.javascriptDialogClosed") {
          managed.pendingDialogRuns.delete(targetId);
        }
      };
      const onDetach = () => {
        managed.pendingDialogRuns.delete(targetId);
      };
      rawDebugger.on("message", onMessage);
      rawDebugger.on("detach", onDetach);
      managed.dialogTrackerDisposers.set(targetId, () => {
        if (typeof rawDebugger.off === "function") {
          rawDebugger.off("message", onMessage);
          rawDebugger.off("detach", onDetach);
        }
      });
    };

    const wrapTargetForDialogGuard = <T extends ReplTarget | undefined>(
      target: T,
    ): T => {
      if (!target) return target;
      const rawDebugger = target.debugger;
      ensureDialogTracker(target.id, rawDebugger);
      let guarded = wrappedDebuggers.get(rawDebugger);
      if (!guarded) {
        const targetId = target.id;
        guarded = {
          attach: (protocolVersion?: string) => rawDebugger.attach(protocolVersion),
          detach: () => rawDebugger.detach(),
          isAttached: () => rawDebugger.isAttached(),
          on: (
            event: Parameters<ReplDebugger["on"]>[0],
            listener: (...args: unknown[]) => void,
          ) => rawDebugger.on(event, listener),
          ...(typeof rawDebugger.off === "function"
            ? {
                off: (
                  event: Parameters<ReplDebugger["on"]>[0],
                  listener: (...args: unknown[]) => void,
                ) => rawDebugger.off!(event, listener),
              }
            : {}),
          sendCommand: async (method: string, params?: Record<string, unknown>) => {
            if (DIALOG_BLOCKED_CDP_METHODS.has(method)) {
              const pending = frameManager.getPendingDialog(targetId);
              if (pending) {
                const state = managed.pendingDialogRuns.get(targetId);
                const activelyHandledInCurrentRun = Boolean(
                  state &&
                    state.hasListener &&
                    managed.activeRun !== null &&
                    state.run === managed.activeRun,
                );
                if (!activelyHandledInCurrentRun) {
                  throw browserError(
                    "BROWSER_DIALOG_OPEN",
                    `A ${pending.type} dialog is open (${pending.message}); resolve it with page.handleDialog(true|false) before acting on the page`,
                  );
                }
              }
            }
            const result = await rawDebugger.sendCommand(method, params);
            if (method === "Page.handleJavaScriptDialog") {
              managed.pendingDialogRuns.delete(targetId);
            }
            return result;
          },
        };
        wrappedDebuggers.set(rawDebugger, guarded);
      }
      return { ...target, debugger: guarded } as T;
    };

    const currentSession = () => managed.activeRun?.session ?? managed.session;
    const currentArtifactDir = () =>
      managed.activeRun?.artifactDir ?? managed.lastArtifactDir;

    const registerDownloadInterceptorForTab = (targetId: string): void => {
      const dm = options.browserDownloadManager;
      if (!dm || managed.tabInterceptorDisposers.has(targetId)) return;
      const entry = currentSession().tabs.get(targetId);
      if (!entry) return;
      const wc = entry.view.webContents;
      const disposer = dm.registerTabDownloadInterceptor(
        wc as never,
        (_event, item) => {
          if (managed.disposed || !managed.downloadListeners.has(targetId)) {
            return false;
          }
          // Only claim downloads on agent-opened tabs (and popups opened from
          // them). Borrowed user tabs always keep the normal Downloads approval
          // flow both during a run and between runs.
          if (entry.openedByAgent !== true) return false;
          if (!managed.activeRun) {
            const withinGrace =
              managed.lastRunEndedAt > 0 &&
              Date.now() - managed.lastRunEndedAt <= popupGraceMs;
            if (!withinGrace) return false;
          }
          const artifactDir = currentArtifactDir();
          if (!artifactDir) return false;

          const guid = randomUUID();
          const suggestedFilename = safeDownloadFilename(item.getFilename());
          const url = item.getURLChain?.()[0] || item.getURL() || "";
          let stageDir: string;
          let stagePath: string;
          try {
            ({ stageDir, stagePath } = prepareStagedDownloadPath(
              artifactDir,
              guid,
              suggestedFilename,
            ));
            item.setSavePath(stagePath);
          } catch {
            return false;
          }

          let resolveDone!: (outcome: StagedDownloadOutcome) => void;
          const donePromise = new Promise<StagedDownloadOutcome>((resolve) => {
            resolveDone = resolve;
          });
          let resolveItemReleased!: () => void;
          const itemReleasedPromise = new Promise<void>((resolve) => {
            resolveItemReleased = resolve;
          });
          const record: StagedDownloadRecord = {
            guid,
            stageDir,
            stagePath,
            cancelItem: () => item.cancel(),
            done: false,
            deleted: false,
            itemReleased: false,
            donePromise,
            resolveDone,
            itemReleasedPromise,
            resolveItemReleased,
          };
          managed.stagedDownloads.set(guid, record);

          item.once("done", (_doneEv, state) => {
            record.itemReleased = true;
            resolveItemReleased();
            if (record.deleted) {
              void rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
            }
            if (record.done) return;
            record.done = true;
            if (state === "completed") {
              resolveDone({ ok: true, path: stagePath });
            } else if (state === "cancelled") {
              resolveDone({ ok: false, error: "Download canceled" });
            } else {
              resolveDone({ ok: false, error: `Download ${String(state || "interrupted")}` });
            }
          });

          managed.repl.emitPageEvent(targetId, "download", {
            guid,
            suggestedFilename,
            url,
          });
          return true;
        },
      );
      managed.tabInterceptorDisposers.set(targetId, disposer);
    };

    const onEventSubscriptionChange = (
      targetId: string,
      event: PageEventName,
      count: number,
    ): void => {
      if (event === "dialog") {
        if (count > 0) managed.dialogListeners.add(targetId);
        else managed.dialogListeners.delete(targetId);
        return;
      }
      if (event !== "download") return;
      if (count > 0) {
        managed.downloadListeners.add(targetId);
        registerDownloadInterceptorForTab(targetId);
      } else {
        managed.downloadListeners.delete(targetId);
        const disposer = managed.tabInterceptorDisposers.get(targetId);
        if (disposer) {
          managed.tabInterceptorDisposers.delete(targetId);
          disposer();
        }
      }
    };

    const requireStagedDownload = (guid: string): StagedDownloadRecord => {
      const rec = managed.stagedDownloads.get(guid);
      if (!rec) {
        throw browserError("BROWSER_COMMAND_FAILED", `Unknown download: ${guid}`);
      }
      return rec;
    };

    const downloadBridge: DownloadBridge | undefined = options.browserDownloadManager
      ? {
          hasDownload: (guid: string) => managed.stagedDownloads.has(guid),
          waitForPath: async (guid: string, signal?: AbortSignal): Promise<string> => {
            const rec = requireStagedDownload(guid);
            if (rec.deleted) {
              throw browserError("BROWSER_COMMAND_FAILED", "Download has been deleted.");
            }
            const outcome = await awaitWithSignal(rec.donePromise, signal);
            if (rec.deleted) {
              throw browserError("BROWSER_COMMAND_FAILED", "Download has been deleted.");
            }
            if (!outcome.ok) {
              throw browserError("BROWSER_COMMAND_FAILED", outcome.error);
            }
            return outcome.path;
          },
          saveAs: async (
            guid: string,
            rawPath: string,
            signal?: AbortSignal,
          ): Promise<WriteOutputFileResult> => {
            const rec = requireStagedDownload(guid);
            if (rec.deleted) {
              throw browserError("BROWSER_COMMAND_FAILED", "Download has been deleted.");
            }
            const outcome = await awaitWithSignal(rec.donePromise, signal);
            if (rec.deleted) {
              throw browserError("BROWSER_COMMAND_FAILED", "Download has been deleted.");
            }
            if (!outcome.ok) {
              throw browserError("BROWSER_COMMAND_FAILED", outcome.error);
            }
            const dest = await resolveReplOutputPath(
              currentArtifactDir(),
              rawPath,
              "download.saveAs",
            );
            if (path.resolve(outcome.path) !== path.resolve(dest.path)) {
              await copyFile(outcome.path, dest.path);
            }
            return dest;
          },
          failure: async (guid: string, signal?: AbortSignal): Promise<string | null> => {
            const rec = requireStagedDownload(guid);
            if (rec.deleted) {
              throw browserError("BROWSER_COMMAND_FAILED", "Download has been deleted.");
            }
            const outcome = await awaitWithSignal(rec.donePromise, signal);
            return outcome.ok ? null : outcome.error;
          },
          cancel: async (guid: string): Promise<void> => {
            const rec = managed.stagedDownloads.get(guid);
            if (!rec || rec.done) return;
            rec.done = true;
            try {
              rec.cancelItem();
            } catch {
              // Item may already be finished.
            }
            rec.resolveDone({ ok: false, error: "Download canceled" });
          },
          delete: async (guid: string): Promise<void> => {
            const rec = requireStagedDownload(guid);
            if (rec.deleted) {
              throw browserError("BROWSER_COMMAND_FAILED", "Download has been deleted.");
            }
            await cleanupStagedDownloadRecord(rec);
          },
        }
      : undefined;

    const resolveInputFilePath = (rawPath: string): Promise<string> =>
      resolveReplInputFilePath(currentArtifactDir(), rawPath, "setInputFiles");

    const targetProvider: AgentBrowserTargetProvider = {
      listTargets: () =>
        agentBrowserTargets(currentSession())
          .listTargets()
          .map((t) => wrapTargetForDialogGuard(t)),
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
          if (managed.activeRun) managed.activeRun.openedTab = true;
          const entry = liveSession.tabs.get(created.id);
          if (entry) {
            await prepareEntryForRepl(liveSession, entry, frameManager);
          }
          return wrapTargetForDialogGuard(created);
        } finally {
          liveSession.agentOpeningTab = false;
        }
      },
      activateTarget: async (targetId) => {
        if (managed.disposed) {
          throw browserError("BROWSER_SESSION_CLOSED", "The desktop browser session was closed");
        }
        const liveSession = currentSession();
        const base = agentBrowserTargets(liveSession);
        await base.activateTarget(targetId);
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
          throw browserError(
            "BROWSER_TARGET_MISMATCH",
            `No open browser tab found for targetId ${targetId}`,
          );
        }
        liveSession.agentTargetTabId = targetId;
        liveSession.nativeActiveTabId = targetId;
        onAgentActivityTabChange?.(liveSession, targetId);
        await prepareEntryForRepl(liveSession, entry, frameManager);
        return wrapTargetForDialogGuard(
          agentBrowserTargets(liveSession)
            .listTargets()
            .find((t) => t.id === targetId),
        );
      },
      attachActiveTab: async () => {
        const liveSession = currentSession();
        const activeId = liveSession.activeTabId;
        const entry = activeId ? liveSession.tabs.get(activeId) : undefined;
        if (!entry || entry.agentTab !== undefined) {
          return null;
        }
        liveSession.agentTargetTabId = entry.tabId;
        liveSession.nativeActiveTabId = entry.tabId;
        onAgentActivityTabChange?.(liveSession, entry.tabId);
        await prepareEntryForRepl(liveSession, entry, frameManager);
        return (
          wrapTargetForDialogGuard(
            agentBrowserTargets(liveSession)
              .listTargets()
              .find((t) => t.id === entry.tabId),
          ) ?? null
        );
      },
      detachTarget: (targetId) => {
        const liveSession = currentSession();
        if (managed.explicitViewportTabs.delete(targetId)) {
          const entry = liveSession.tabs.get(targetId);
          if (entry) setExplicitViewport(liveSession, entry, false);
        }
        managed.downloadListeners.delete(targetId);
        cleanupDialogTrackingForTab(targetId);
        const disposer = managed.tabInterceptorDisposers.get(targetId);
        if (disposer) {
          managed.tabInterceptorDisposers.delete(targetId);
          disposer();
        }
        if (liveSession.agentTargetTabId === targetId) {
          liveSession.agentTargetTabId = undefined;
          onAgentActivityTabChange?.(liveSession, undefined);
        }
        if (liveSession.nativeActiveTabId === targetId) {
          liveSession.nativeActiveTabId = undefined;
        }
        liveSession.snapshotDeltaBaseline = undefined;
      },
      getTabOwnership: (targetId) => {
        const entry = currentSession().tabs.get(targetId);
        if (!entry || entry.agentTab !== undefined) return undefined;
        return entry.openedByAgent === true ? "owned" : "borrowed";
      },
      closeTarget: (targetId) => {
        const liveSession = currentSession();
        if (managed.explicitViewportTabs.delete(targetId)) {
          const entry = liveSession.tabs.get(targetId);
          if (entry) setExplicitViewport(liveSession, entry, false);
        }
        cleanupDialogTrackingForTab(targetId);
        agentBrowserTargets(liveSession).closeTarget(targetId);
        if (liveSession.agentTargetTabId === targetId) {
          liveSession.agentTargetTabId = undefined;
          onAgentActivityTabChange?.(liveSession, undefined);
        }
        liveSession.nativeActiveTabId = undefined;
        liveSession.snapshotDeltaBaseline = undefined;
      },
    };

    const approvalCheck = async (request: ApprovalRequest) => {
      const activeRun = managed.activeRun;
      // The engine drops sandbox calls made outside a run, but a call already
      // in progress when its run timed out, aborted, or finished can still get
      // here after another run starts: refuse if its signal is aborted, came
      // from a retired run, or does not match the current run's bound signal.
      if (!activeRun || activeRun.signal?.aborted) {
        return { approved: false, reason: "no active run" };
      }
      if (request.signal?.aborted) {
        return { approved: false, reason: "run aborted" };
      }
      if (request.signal) {
        if (
          managed.retiredRunSignals.has(request.signal) ||
          (activeRun.engineSignal && activeRun.engineSignal !== request.signal)
        ) {
          return { approved: false, reason: "stale run" };
        }
        activeRun.engineSignal ??= request.signal;
      }
      if (!activeRun.requestApproval) {
        return { approved: true };
      }
      const approvalSignal = combineRunSignals(request.signal, activeRun.signal);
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

      let reply = await activeRun.requestApproval(base, approvalSignal);
      if (managed.activeRun !== activeRun || approvalSignal?.aborted) {
        return { approved: false, reason: "run aborted" };
      }
      if (!reply.approved && reply.needImage && request.captureElementCrop) {
        const image = await request.captureElementCrop().catch(() => undefined);
        if (managed.activeRun !== activeRun || approvalSignal?.aborted) {
          return { approved: false, reason: "run aborted" };
        }
        reply = await activeRun.requestApproval(
          {
            ...base,
            hasRect: Boolean(image),
            ...(image ? { image } : {}),
          },
          approvalSignal,
        );
        if (managed.activeRun !== activeRun || approvalSignal?.aborted) {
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
        const blocked = await filler.screenshotBlocked(
          sessionId,
          docKey,
          vaultCdp(targetEntry),
        );
        if (blocked) throw browserError("BROWSER_SECRET_ON_SCREEN", blocked);
        return;
      }

      if (KEY_PRESS_ACTIONS.has(request.action)) {
        const locked = await filler.keyPressBlocked(
          sessionId,
          docKey,
          vaultCdp(targetEntry),
        );
        if (locked) throw browserError("BROWSER_SECRET_FIELD_LOCKED", locked);
        return;
      }

      const isValueAttrRead =
        request.action === "locator.getAttribute" &&
        typeof request.attribute === "string" &&
        request.attribute.trim().toLowerCase() === "value";
      if (
        (SECRET_LOCKED_READ_ACTIONS.has(request.action) || isValueAttrRead) &&
        filler.hasFilledSecret(sessionId, docKey)
      ) {
        throw browserError(
          "BROWSER_SECRET_FIELD_LOCKED",
          "Reading page scripts or input values is refused while this page holds a password or 2FA code Orchestrator filled. Submit or navigate away first.",
        );
      }
    };

    const vaultBridge = async (
      request: VaultBridgeRequest,
      signal?: AbortSignal,
    ): Promise<unknown> => {
      throwIfAborted(signal);
      const filler = options.credentialFiller;
      if (!filler) {
        throw browserError(
          "BROWSER_VAULT_UNAVAILABLE",
          "The credential vault is unavailable",
        );
      }
      const activeRun = managed.activeRun;
      if (!activeRun || activeRun.signal?.aborted || typeof activeRun.projectId !== "string") {
        throw browserError(
          "BROWSER_VAULT_UNAVAILABLE",
          "Credential fills need the daemon's project scope",
        );
      }
      if (signal) {
        if (
          managed.retiredRunSignals.has(signal) ||
          (activeRun.engineSignal && activeRun.engineSignal !== signal)
        ) {
          throw browserError(
            "BROWSER_COMMAND_CANCELLED",
            "Credential fill belonged to a previous browser_run invocation",
          );
        }
        activeRun.engineSignal ??= signal;
      }
      if (!activeRun.requestApproval) {
        throw browserError(
          "BROWSER_VAULT_UNAVAILABLE",
          "Saved credentials need the approval bridge, which is unavailable",
        );
      }
      const vaultSignal = combineRunSignals(signal, activeRun.signal);
      const liveSession = activeRun.session;
      const targetEntry = resolveExplicitOrAgentTab(liveSession, request.targetId);
      if (!targetEntry) {
        throw browserError(
          "BROWSER_TARGET_UNAVAILABLE",
          "Active browser tab is unavailable",
        );
      }

      const isFillSecret = request.action === "fillSecret";
      const fillOpts = isFillSecret ? request.options : undefined;
      const loginOpts = !isFillSecret ? request.options : undefined;
      const rawField = fillOpts?.field ?? fillOpts?.name;
      if (isFillSecret && !isVaultField(rawField)) {
        throw browserError(
          "INVALID_ARGUMENT",
          "field must be username, password, or totp",
        );
      }
      const itemId =
        (isFillSecret
          ? fillOpts?.itemId ?? fillOpts?.account
          : loginOpts?.itemId ?? loginOpts?.account) || undefined;
      const requestedOrigin =
        (isFillSecret ? fillOpts?.origin : loginOpts?.origin) || undefined;

      if (isFillSecret) {
        const focusRef = fillOpts?.ref?.trim();
        const focusSelector = fillOpts?.selector?.trim();
        if (focusRef) {
          await runtime.runAction(
            sessionId,
            "focus",
            { ref: focusRef },
            targetProvider,
            signal,
          );
        } else if (focusSelector) {
          if (REF_SELECTOR_PATTERN.test(focusSelector)) {
            await runtime.runAction(
              sessionId,
              "focus",
              { ref: focusSelector.replace(/^@/, "") },
              targetProvider,
              signal,
            );
          } else {
            await targetEntry.view.webContents.executeJavaScriptInIsolatedWorld(
              1013,
              [
                {
                  code: `(() => {
                    const el = document.querySelector(${JSON.stringify(focusSelector)});
                    if (!el || typeof el.focus !== "function") return false;
                    el.focus();
                    return document.activeElement === el;
                  })()`,
                },
              ],
            );
          }
        }
      }

      const makeFillTarget = (
        projectId: string,
        approvedOrigin?: string,
      ) => ({
        cdp: targetEntry.view.webContents.debugger,
        sessionId,
        projectId,
        pageURL: () => targetEntry.view.webContents.getURL(),
        pageTitle: () => targetEntry.view.webContents.getTitle(),
        documentKey: () => vaultDocumentKey(targetEntry),
        signal,
        ...(approvedOrigin ? { approvedOrigin } : {}),
        ...(requestedOrigin ? { requestedOrigin } : {}),
      });

      const description = await queueNativeOperation(
        liveSession,
        async () => {
          await prepareEntryForRepl(liveSession, targetEntry, frameManager);
          await ensureDebugger(targetEntry);
          return filler.describe(makeFillTarget(activeRun.projectId!), {
            action: isFillSecret ? "fill-secret" : "login",
            itemId,
          });
        },
        signal,
      );

      const approvalReply = await activeRun.requestApproval(
        {
          category: "vault",
          action: isFillSecret ? "vault.fillSecret" : "vault.login",
          url: targetEntry.view.webContents.getURL(),
          pageTitle: targetEntry.view.webContents.getTitle(),
          vault: {
            action: isFillSecret ? "fill-secret" : "login",
            ...(isFillSecret && isVaultField(rawField) ? { field: rawField } : {}),
            ...(itemId ? { itemId } : {}),
            ...(requestedOrigin ? { origin: requestedOrigin } : {}),
            description: description as unknown as Record<string, unknown>,
          },
        },
        vaultSignal,
      );
      if (managed.activeRun !== activeRun || vaultSignal?.aborted) {
        throw browserError(
          "BROWSER_COMMAND_CANCELLED",
          "Browser run ended while waiting for credential approval",
        );
      }

      if (!approvalReply.approved) {
        throw browserError(
          approvalReply.code ||
            (approvalReply.timedOut
              ? "BROWSER_APPROVAL_TIMEOUT"
              : "BROWSER_ACTION_DENIED"),
          approvalReply.reason || "Saved credential fill was denied",
        );
      }

      if (
        approvalReply.vault?.candidates &&
        approvalReply.vault.candidates.length > 0
      ) {
        return {
          filled: [],
          origin: approvalReply.vault.origin ?? description.origin,
          candidates: approvalReply.vault.candidates,
        };
      }

      const approvedOrigin = approvalReply.vault?.approvedOrigin;
      const approvedItemId = approvalReply.vault?.itemId ?? itemId;
      const authoritativeProjectId =
        approvalReply.vault?.projectId ?? activeRun.projectId;
      if (!approvedOrigin || !approvedItemId) {
        throw browserError(
          "BROWSER_VAULT_UNAVAILABLE",
          "Saved credential approval reply was incomplete",
        );
      }

      return queueNativeOperation(
        liveSession,
        async () => {
          if (liveSession.tabs.get(targetEntry.tabId) !== targetEntry) {
            throw browserError(
              "BROWSER_TARGET_UNAVAILABLE",
              "The browser tab closed while waiting for credential approval",
            );
          }
          await ensureDebugger(targetEntry);
          const approvedTarget = makeFillTarget(
            authoritativeProjectId,
            approvedOrigin,
          );
          if (isFillSecret) {
            return filler.fillSecret(approvedTarget, {
              itemId: approvedItemId,
              field: rawField as VaultField,
            });
          }
          return filler.login(approvedTarget, { itemId: approvedItemId });
        },
        signal,
      );
    };

    const sandboxOptions: ConstructorParameters<typeof BrowserReplSession>[0] = {
      sessionId,
      runtime,
      frameManager: runtime.getFrameManager(),
      targetProvider,
      approvalCheck: enableApprovals ? approvalCheck : undefined,
      vaultBridge,
      documentGuard,
      writeOutputFile: (rawPath, bytes, source) =>
        writeReplOutputFile(currentArtifactDir(), rawPath, bytes, source),
      resolveInputFilePath,
      downloadBridge,
      onEventSubscriptionChange,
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
        const signal = run?.signal;
        const isStopped = () =>
          managed.disposed ||
          signal?.aborted === true ||
          (run !== null && managed.activeRun !== run);
        if (isStopped()) return;
        const liveSession = currentSession();
        const entry = liveSession.tabs.get(targetId);
        if (!entry) return;
        // Re-prime offscreen tabs whose renderer swapped during page.goto()
        // (e.g. about:blank -> https://...) and re-apply focus emulation when
        // offscreen or when the window is hidden/unfocused so an immediate
        // follow-up click reaches Chromium's new RenderWidgetHostView.
        await keepAgentTabPainted(liveSession, entry);
        if (isStopped()) return;
        const currentAfterPrime = currentSession();
        if (currentAfterPrime.tabs.get(targetId) !== entry) return;
        if (
          needsAgentFocusEmulation(currentAfterPrime, entry) &&
          !frameManager.getPendingDialog(entry.tabId)
        ) {
          await ensureDebugger(entry).catch(() => undefined);
          await emulateAgentFocus(entry);
          if (isStopped()) return;
        }
        const appliedZoom = syncAutoDesktopFit(currentAfterPrime, entry);
        if (appliedZoom === null) return;
        const wc = entry.view.webContents;
        if (wc.isDestroyed?.() || typeof wc.executeJavaScript !== "function") return;
        const deadline = Date.now() + 250;
        for (;;) {
          if (isStopped() || wc.isDestroyed?.() || Date.now() >= deadline) return;
          const evalResult = await evaluateWithDeadline(
            () => wc.executeJavaScript("window.innerWidth"),
            deadline,
            signal,
          );
          if (evalResult.timedOut || isStopped()) return;
          const width = evalResult.value;
          if (typeof width !== "number" || width >= MIN_STABLE_AI_TAB_VIEWPORT.width) {
            return;
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0 || isStopped()) return;
          if (syncAutoDesktopFit(currentSession(), entry) === null) return;
          const slept = await sleepWithSignal(Math.min(15, remaining), signal);
          if (!slept || isStopped()) return;
        }
      },
      maxImages: DEFAULT_MAX_REPL_IMAGES,
      maxImageBytes: PRE_DOWNSCALE_IMAGE_BYTES,
      maxTotalImageBytes: PRE_DOWNSCALE_TOTAL_IMAGE_BYTES,
    };
    managed.repl = deps.createSandbox
      ? deps.createSandbox(sandboxOptions)
      : new BrowserReplSession(sandboxOptions);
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

  const waitForPopupSettlement = (
    session: BrowserSessionEntry,
    popup: BrowserEntry,
  ): Promise<void> => {
    const contents = popup.view.webContents;
    const isNavigated = () => {
      if (contents.isDestroyed?.()) return true;
      const url = contents.getURL() || popup.state.url || "";
      return !isPlaceholderPopupUrl(url) && !contents.isLoading();
    };
    if (isNavigated()) return Promise.resolve();

    return new Promise<void>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const removeListener = (event: string, listener: (...args: unknown[]) => void) => {
        if (typeof contents.off === "function") {
          contents.off(event as never, listener as never);
        } else if (typeof contents.removeListener === "function") {
          contents.removeListener(event as never, listener as never);
        }
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        removeListener("did-navigate", check);
        removeListener("did-finish-load", check);
        removeListener("dom-ready", check);
        removeListener("destroyed", finish);
        resolve();
      };
      const check = () => {
        if (
          session.tabs.get(popup.tabId) !== popup ||
          contents.isDestroyed?.() ||
          isNavigated()
        ) {
          finish();
        }
      };
      contents.on("did-navigate", check);
      contents.on("did-finish-load", check);
      contents.on("dom-ready", check);
      contents.on("destroyed", finish);
      timer = setTimeout(finish, popupGraceMs);
      timer.unref?.();
    });
  };

  const hasPopupDocumentContent = async (
    popup: BrowserEntry,
    signal?: AbortSignal,
  ): Promise<boolean> => {
    const contents = popup.view.webContents;
    if (contents.isDestroyed?.()) return false;
    // A popup still loading a slow redirect/response must not be closed.
    if (contents.isLoading?.()) return true;
    const title = (contents.getTitle?.() || popup.state.title || "").trim();
    if (
      title &&
      title.toLowerCase() !== "about:blank" &&
      title.toLowerCase() !== "about:srcdoc"
    ) {
      return true;
    }
    if (typeof contents.executeJavaScript !== "function") return false;
    const res = await evaluateWithDeadline(
      () =>
        contents.executeJavaScript(
          `(() => {
            const t = (document.title || "").trim().toLowerCase();
            if (t && t !== "about:blank" && t !== "about:srcdoc") return true;
            const body = document.body;
            if (!body) return false;
            if ((body.innerText || "").trim().length > 0) return true;
            if (body.childElementCount > 0) return true;
            return false;
          })()`,
        ),
      Date.now() + 200,
      signal,
    );
    // If probing times out or fails while active, err on the side of keeping the popup.
    if (res.timedOut) return true;
    return res.value === true;
  };

  const onPopupCreated = (
    session: BrowserSessionEntry,
    opener: BrowserEntry,
    popup: BrowserEntry,
    fromAgent: boolean,
    rawUrl?: string,
    windowName?: string,
  ): void => {
    const managed = sessions.get(session.sessionId);
    if (!managed || managed.disposed) return;
    managed.repl.emitPageEvent(opener.tabId, "popup", {
      url: rawUrl ?? popup.view.webContents.getURL() ?? popup.state.url ?? "",
      windowName: windowName ?? "",
      targetId: popup.tabId,
    });
    const activeRun = managed.activeRun;
    const withinGrace =
      activeRun !== null ||
      (managed.lastRunEndedAt > 0 &&
        Date.now() - managed.lastRunEndedAt <= popupGraceMs);
    if (!withinGrace) return;
    if (
      !shouldTrackReplPopup({
        fromAgent,
        agentTargetTabId: session.agentTargetTabId,
        openerTabId: opener.tabId,
      })
    ) {
      return;
    }

    const tracked = (async () => {
      await waitForPopupSettlement(session, popup);
      if (managed.disposed) return;
      if (session.tabs.get(popup.tabId) !== popup) return;
      if (popup.view.webContents.isDestroyed?.()) return;

      const rawUrl = popup.view.webContents.getURL() || popup.state.url || "";
      if (isPlaceholderPopupUrl(rawUrl)) {
        // Never auto-close a blank/srcdoc popup on a fixed timer: pages often
        // open window.open('') and populate it via document.write() or set
        // location after an async request that exceeds the 2s grace window.
        // Skip the [system] notice while it is still empty, keeping the tab open.
        const hasContent = await hasPopupDocumentContent(popup, activeRun?.signal);
        if (managed.disposed) return;
        if (session.tabs.get(popup.tabId) !== popup) return;
        if (popup.view.webContents.isDestroyed?.()) return;
        const latestUrl = popup.view.webContents.getURL() || popup.state.url || "";
        if (isPlaceholderPopupUrl(latestUrl) && !hasContent) {
          return;
        }
      }

      const settledUrl = popup.view.webContents.getURL() || popup.state.url || "";
      if (isPlaceholderPopupUrl(settledUrl) && popup.view.webContents.isLoading?.()) {
        // Still loading a slow redirect — keep the tab open without emitting a misleading blank notice.
        return;
      }

      const tabs = openAgentTabs(session);
      const index = tabs.findIndex((entry) => entry.tabId === popup.tabId);
      const safeTitle = sanitizeBrowserTitle(
        popup.view.webContents.getTitle() || popup.state.title || "Untitled",
      );
      const safeUrl = sanitizeBrowserURL(settledUrl);
      const tabHint =
        index >= 0
          ? ` — access via tabs[${index}] or switch with page = tabs[${index}];`
          : "";
      const notice: ReplOutputEntry = {
        level: "log",
        text: `[system] popup opened: ${safeTitle} (${safeUrl})${tabHint}`,
      };
      if (activeRun && managed.activeRun === activeRun) {
        activeRun.popupAdopted = true;
        activeRun.popupNotices.push(notice);
      } else {
        managed.queuedPopupAdopted = true;
        managed.queuedNotices.push(notice);
      }
    })();

    if (activeRun) {
      activeRun.pendingPopups.add(tracked);
      void tracked.finally(() => activeRun.pendingPopups.delete(tracked));
    }
  };

  const onTabCrashed = (
    session: BrowserSessionEntry,
    entry: BrowserEntry,
  ): void => {
    const managed = sessions.get(session.sessionId);
    if (!managed || managed.disposed) return;
    managed.repl.emitPageEvent(entry.tabId, "crash");
  };

  const onTabClosed = (
    session: BrowserSessionEntry,
    tabId: string,
  ): void => {
    const managed = sessions.get(session.sessionId);
    if (!managed || managed.disposed) return;
    managed.downloadListeners.delete(tabId);
    managed.dialogListeners.delete(tabId);
    managed.pendingDialogRuns.delete(tabId);
    const dialogDisposer = managed.dialogTrackerDisposers.get(tabId);
    if (dialogDisposer) {
      managed.dialogTrackerDisposers.delete(tabId);
      dialogDisposer();
    }
    const disposer = managed.tabInterceptorDisposers.get(tabId);
    if (disposer) {
      managed.tabInterceptorDisposers.delete(tabId);
      disposer();
    }
    managed.repl.emitPageEvent(tabId, "close");
  };

  const clearManagedDownloads = async (managed: ManagedReplSession): Promise<void> => {
    for (const disposer of managed.dialogTrackerDisposers.values()) {
      disposer();
    }
    managed.dialogTrackerDisposers.clear();
    managed.dialogListeners.clear();
    managed.pendingDialogRuns.clear();
    for (const disposer of managed.tabInterceptorDisposers.values()) {
      disposer();
    }
    managed.tabInterceptorDisposers.clear();
    managed.downloadListeners.clear();
    const records = [...managed.stagedDownloads.values()];
    managed.stagedDownloads.clear();
    await Promise.all(records.map((rec) => cleanupStagedDownloadRecord(rec)));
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
      throw browserError(
        "INVALID_ARGUMENT",
        "code is required unless reset is true",
      );
    }
    const timeoutMs = normalizeRunTimeoutMs(args.timeoutMs);

    return withSessionRunLock(session.sessionId, signal, async () => {
      const managed = getOrCreateSession(session, runtime);
      if (reset) {
        await clearManagedDownloads(managed);
        await managed.repl.reset();
        releaseViewOverrides(managed, session);
        managed.queuedNotices.length = 0;
        managed.queuedPopupAdopted = false;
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
          : undefined) ??
        (session.tabs.size > 0 ? agentEntry(session) : undefined);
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
      const runAbort = linkRunAbortSignal(signal);
      const runSignal = runAbort.controller.signal;
      const activeRun: ActiveReplRun = {
        session,
        projectId: typeof args._projectId === "string" ? args._projectId : undefined,
        artifactDir: runArtifactDir ?? managed.lastArtifactDir,
        requestApproval: context?.requestApproval,
        signal: runSignal,
        openedTab: false,
        popupAdopted: false,
        popupNotices: [],
        pendingPopups: new Set(),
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
      if (managed.queuedNotices.length > 0) {
        systemNotes.push(...managed.queuedNotices.splice(0));
      }
      const hadQueuedPopup = managed.queuedPopupAdopted;
      managed.queuedPopupAdopted = false;

      let result: ReplRunResult;
      try {
        result = await managed.repl.run(code, { timeoutMs, signal: runSignal });
        // Wait for any popups opened by this script to settle within grace so
        // their steering notice lands in this run's output.
        if (activeRun.pendingPopups.size > 0 && !runSignal.aborted) {
          const settleAll = Promise.allSettled([...activeRun.pendingPopups]);
          await Promise.race([
            settleAll,
            new Promise<void>((resolve) => {
              runSignal.addEventListener("abort", () => resolve(), { once: true });
            }),
          ]);
        }
        if (activeRun.popupNotices.length > 0) {
          systemNotes.push(...activeRun.popupNotices);
        }
        const tabCount = openAgentTabs(session).length;
        if (
          (activeRun.openedTab || activeRun.popupAdopted || hadQueuedPopup) &&
          tabCount >= OPEN_TAB_WARNING_THRESHOLD
        ) {
          systemNotes.push({
            level: "warn",
            text: `[warning] ${tabCount} tabs are open. Close tabs you do not need as you work.`,
          });
        }
      } finally {
        runAbort.dispose();
        if (!runAbort.controller.signal.aborted) {
          runAbort.controller.abort();
        }
        if (activeRun.engineSignal) {
          managed.retiredRunSignals.add(activeRun.engineSignal);
        }
        if (managed.activeRun === activeRun) {
          managed.activeRun = null;
          managed.lastRunEndedAt = Date.now();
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

  const dispose = async (sessionId: string): Promise<void> => {
    const managed = sessions.get(sessionId);
    if (!managed) return;
    sessions.delete(sessionId);
    managed.disposed = true;
    managed.activeRun = null;
    await clearManagedDownloads(managed);
    await managed.repl.dispose().catch(() => undefined);
    releaseViewOverrides(managed, managed.session);
  };

  const disposeAll = async (): Promise<void> => {
    const ids = [...sessions.keys()];
    await Promise.all(ids.map((id) => dispose(id)));
  };

  return {
    run,
    onPopupCreated,
    onTabCrashed,
    onTabClosed,
    hasSessions: () => sessions.size > 0,
    dispose,
    disposeAll,
  };
}
