// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  computeDesktopFitZoom,
  initAgentTabZoom,
  isReconcilingTabZoom,
  markUserZoomOverride,
  reconcileTabZoom,
  setTabExplicitViewport,
} from "./tab-zoom";
import type { BrowserEntry, BrowserSessionEntry } from "./types";

function makeEntry(tabId: string, openedByAgent: boolean): {
  entry: BrowserEntry;
  zoom: { factor: number; mode: string; setFactorCalls: number[]; setModeCalls: string[] };
} {
  const zoom = { factor: 1, mode: "default", setFactorCalls: [] as number[], setModeCalls: [] as string[] };
  const wc = {
    isDestroyed: () => false,
    getZoomFactor: () => zoom.factor,
    setZoomFactor: vi.fn((z: number) => {
      expect(isReconcilingTabZoom(wc)).toBe(true);
      zoom.factor = z;
      zoom.setFactorCalls.push(z);
    }),
    getZoomMode: () => zoom.mode,
    setZoomMode: vi.fn((m: string) => {
      zoom.mode = m;
      zoom.setModeCalls.push(m);
    }),
  };
  const entry = {
    tabId,
    openedByAgent,
    view: {
      webContents: wc,
      getBounds: () => ({ x: 0, y: 0, width: 500, height: 600 }),
    },
  } as unknown as BrowserEntry;
  return { entry, zoom };
}

function makeSession(overrides: Partial<BrowserSessionEntry> = {}): BrowserSessionEntry {
  return {
    sessionId: "s-zoom",
    activeTabId: "t-agent",
    visible: true,
    bounds: { x: 0, y: 0, width: 500, height: 600 },
    ...overrides,
  } as unknown as BrowserSessionEntry;
}

describe("tab-zoom", () => {
  it("computes clamped desktop-fit zoom only below 960px", () => {
    expect(computeDesktopFitZoom(500)).toBeCloseTo(500 / 1280, 6);
    expect(computeDesktopFitZoom(200)).toBe(0.25);
    expect(computeDesktopFitZoom(960)).toBe(1);
    expect(computeDesktopFitZoom(1280)).toBe(1);
    expect(computeDesktopFitZoom(0)).toBe(1);
  });

  it("never touches borrowed user tabs", () => {
    const { entry, zoom } = makeEntry("t-user", false);
    const session = makeSession({ activeTabId: "t-user" });
    initAgentTabZoom(entry);
    expect(entry.zoomPolicy).toBeUndefined();
    expect(reconcileTabZoom(session, entry)).toBeNull();
    expect(setTabExplicitViewport(session, entry, true)).toBeNull();
    expect(zoom.setFactorCalls).toEqual([]);
    expect(zoom.setModeCalls).toEqual([]);
  });

  it("applies isolated desktop-fit on agent tabs, keeps zoom while inactive in visible panel, and resets on park/live/widen/explicit-viewport", () => {
    const { entry, zoom } = makeEntry("t-agent", true);
    const session = makeSession({ activeTabId: "t-agent", visible: true, bounds: { x: 0, y: 0, width: 500, height: 600 } });

    initAgentTabZoom(entry);
    expect(entry.zoomPolicy).toBe("desktop-fit");
    expect(zoom.mode).toBe("isolated");

    // Narrow visible active tab fits to 500/1280.
    expect(reconcileTabZoom(session, entry)).toBeCloseTo(500 / 1280, 6);
    expect(zoom.factor).toBeCloseTo(500 / 1280, 6);

    // Switching to another tab while panel stays visible keeps zoom untouched (zero flash).
    session.activeTabId = "t-other";
    const callsBeforeSwitch = zoom.setFactorCalls.length;
    expect(reconcileTabZoom(session, entry)).toBeCloseTo(500 / 1280, 6);
    expect(zoom.setFactorCalls.length).toBe(callsBeforeSwitch);

    // Parking offscreen for 1440x900 agent capture restores 1.0x.
    expect(reconcileTabZoom(session, entry, { parked: true })).toBe(1);
    expect(zoom.factor).toBe(1);

    // Switching back re-applies desktop-fit cleanly; explicit viewport sets 1.0x and restores on clear.
    session.activeTabId = "t-agent";
    expect(reconcileTabZoom(session, entry)).toBeCloseTo(500 / 1280, 6);
    expect(setTabExplicitViewport(session, entry, true)).toBe(1);
    expect(entry.zoomPolicy).toBe("explicit-viewport");
    expect(reconcileTabZoom(session, entry)).toBe(1);
    expect(setTabExplicitViewport(session, entry, false)).toBeCloseTo(500 / 1280, 6);

    // Mobile live stream forces 1.0x; clearing live and widening >= 960px stays 1.0x.
    session.live = { tabId: "t-agent" } as unknown as BrowserSessionEntry["live"];
    expect(reconcileTabZoom(session, entry)).toBe(1);
    session.live = undefined;
    session.bounds = { x: 0, y: 0, width: 1024, height: 700 };
    expect(reconcileTabZoom(session, entry)).toBe(1);
  });

  it("respects manual user zoom override forever", () => {
    const { entry, zoom } = makeEntry("t-agent", true);
    const session = makeSession({ activeTabId: "t-agent" });
    initAgentTabZoom(entry);
    expect(reconcileTabZoom(session, entry)).toBeCloseTo(500 / 1280, 6);

    zoom.factor = 1.25;
    markUserZoomOverride(entry);
    expect(entry.zoomPolicy).toBe("user-override");
    const callsBefore = zoom.setFactorCalls.length;
    expect(reconcileTabZoom(session, entry)).toBeNull();
    expect(setTabExplicitViewport(session, entry, true)).toBeNull();
    expect(zoom.setFactorCalls.length).toBe(callsBefore);
    expect(zoom.factor).toBe(1.25);
  });
});
