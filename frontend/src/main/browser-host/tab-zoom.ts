import { ensureDebugger, unlessUnanswered } from "./network-capture";
import type { BrowserEntry, BrowserSessionEntry } from "./types";

export const DESKTOP_FIT_MIN_PANEL_WIDTH = 960;
export const DESKTOP_FIT_TARGET_WIDTH = 1280;
export const DESKTOP_FIT_MIN_ZOOM = 0.25;
export const CHROME_MAX_PINCH_ZOOM = process.platform === "darwin" ? 3 : 4;

// Tracks WebContents currently being updated by reconcileTabZoom so Electron's
// synchronous zoom-changed events are not misclassified as user overrides.
const reconcilingWebContents = new WeakSet<object>();

export function computeDesktopFitZoom(panelWidth: number): number {
  if (!Number.isFinite(panelWidth) || panelWidth <= 0 || panelWidth >= DESKTOP_FIT_MIN_PANEL_WIDTH) {
    return 1;
  }
  return Math.min(1, Math.max(DESKTOP_FIT_MIN_ZOOM, panelWidth / DESKTOP_FIT_TARGET_WIDTH));
}

export function isReconcilingTabZoom(webContents: object | undefined): boolean {
  return Boolean(webContents && reconcilingWebContents.has(webContents));
}

/**
 * Initialize desktop-fit zoom isolation for an agent-opened tab at creation.
 * Never touches user-opened / borrowed tabs.
 */
export function initAgentTabZoom(entry: BrowserEntry): void {
  if (entry.openedByAgent !== true || entry.agentTab !== undefined) return;
  entry.zoomPolicy = "desktop-fit";
  const wc = entry.view.webContents;
  if (wc && !wc.isDestroyed?.() && typeof wc.setZoomMode === "function") {
    try {
      wc.setZoomMode("isolated");
    } catch {
      // Best-effort on stubbed or tearing-down WebContents.
    }
  }
}

/** A drag locates both ends first; scrolling to the second pans a pinch-zoomed page off the first. */
export async function resetPinchZoom(entry: BrowserEntry): Promise<void> {
  await unlessUnanswered(
    ensureDebugger(entry).then(() =>
      entry.view.webContents.debugger?.sendCommand("Emulation.setPageScaleFactor", { pageScaleFactor: 1 }),
    ),
  );
}

/**
 * Record a manual user zoom action (shortcut or zoom-changed event).
 * Once set, reconcileTabZoom leaves the tab's zoom factor under user control.
 */
export function markUserZoomOverride(entry: BrowserEntry): void {
  if (entry.openedByAgent !== true) return;
  const wc = entry.view.webContents;
  if (wc && reconcilingWebContents.has(wc)) return;
  entry.zoomPolicy = "user-override";
}

/**
 * Toggle explicit viewport override (from REPL page.setViewportSize) without
 * overriding a user's manual zoom choice or touching borrowed user tabs.
 */
export function setTabExplicitViewport(
  session: BrowserSessionEntry,
  entry: BrowserEntry,
  active: boolean,
): number | null {
  if (entry.openedByAgent !== true || entry.agentTab !== undefined) return null;
  if (entry.zoomPolicy === "user-override") return null;
  entry.zoomPolicy = active ? "explicit-viewport" : "desktop-fit";
  return reconcileTabZoom(session, entry);
}

/**
 * Single idempotent zoom reconciler for agent-opened tabs. Call on tab create,
 * resize, tab switch, navigation, offscreen park, mobile live stream, and
 * explicit viewport changes.
 */
export function reconcileTabZoom(
  session: BrowserSessionEntry,
  entry: BrowserEntry,
  options?: { parked?: boolean },
): number | null {
  if (entry.openedByAgent !== true || entry.agentTab !== undefined) return null;
  if (entry.zoomPolicy === "user-override") return null;
  const wc = entry.view.webContents;
  if (!wc || wc.isDestroyed?.() || typeof wc.setZoomFactor !== "function") return null;

  const isActive = session.activeTabId === entry.tabId;
  const isLive = session.live?.tabId === entry.tabId;
  const isParked = options?.parked === true;

  // Keep isolated zoom applied while an agent tab is merely inactive behind
  // another tab in a visible panel so switching back paints at the fitted zoom
  // on the very first frame (zero flash).
  if (!isParked && !isLive && session.visible && !isActive && entry.zoomPolicy !== "explicit-viewport") {
    return typeof wc.getZoomFactor === "function" ? wc.getZoomFactor() : 1;
  }

  let targetZoom = 1;
  if (
    !isParked &&
    !isLive &&
    session.visible &&
    isActive &&
    entry.zoomPolicy !== "explicit-viewport"
  ) {
    const boundsWidth =
      session.bounds.width > 0
        ? session.bounds.width
        : typeof entry.view.getBounds === "function"
          ? entry.view.getBounds().width
          : 0;
    targetZoom = computeDesktopFitZoom(boundsWidth);
  }

  const currentZoom = typeof wc.getZoomFactor === "function" ? wc.getZoomFactor() : 1;
  reconcilingWebContents.add(wc);
  try {
    if (typeof wc.setZoomMode === "function") {
      wc.setZoomMode("isolated");
    }
    if (Math.abs(currentZoom - targetZoom) > 1e-4) {
      wc.setZoomFactor(targetZoom);
    }
  } finally {
    reconcilingWebContents.delete(wc);
  }
  return targetZoom;
}
