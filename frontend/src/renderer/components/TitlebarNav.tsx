import { useReducedMotion } from "motion/react";
import { useCanGoBack, useRouter } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, PanelLeft } from "@/components/app-icons";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { SHELL_SPRING, stepSpring, type SpringState } from "../lib/motion";
import { SHELL_PANEL_SPRING } from "@/lib/motion-spring";
import { isShellSweeping, onShellSweepEnd } from "../lib/shell-sweep";
import { newDesktopUiEnabled } from "../lib/new-desktop-ui";
import { isLinuxPlatform, isMacPlatform } from "../lib/platform";
import { sidebarIsVisible, useUiStore } from "../stores/ui-store";
import { AOMascot } from "./AOMascot";
import type { AppShortcutId } from "../../shared/shortcuts";
import { BuildInfoTooltip } from "./BuildInfoTooltip";
import { Button } from "./ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";

const isMac = isMacPlatform();
const isLinux = isLinuxPlatform();
const noDragStyle = isMac
  ? ({ WebkitAppRegion: "no-drag" } as React.CSSProperties)
  : undefined;

// Sidebar chrome cluster (sidebar toggle + history arrows). It stays fixed while
// the sidebar expands or collapses. macOS pins it beside the traffic lights;
// Linux has no traffic lights, so it sits at the sidebar's top-left. (Windows
// keeps these controls in its own titlebar.)
// The installed router has no useCanGoForward, and deriving one as
// `__TSR_index < history.length - 1` (the upstream hook's approach) is wrong
// here: window.history.length also counts entries the router never created —
// the WebContents' initial blank entry, pre-router loads — so the tip of the
// stack still reads as "forward available" and the arrow no-ops. Instead,
// track the highest router index reachable on the live stack: a PUSH discards
// the forward entries (the new index is the tip); BACK/FORWARD/GO only move
// within it. After a mid-stack reload the tip resets to the current entry —
// forward greys out rather than dangle on entries we can no longer see.
export function useCanGoForward(): boolean {
  const router = useRouter();
  const [canGoForward, setCanGoForward] = useState(false);
  useEffect(() => {
    let tip = router.history.location.state.__TSR_index;
    return router.history.subscribe(({ location, action }) => {
      const index = location.state.__TSR_index;
      tip = action.type === "PUSH" ? index : Math.max(tip, index);
      setCanGoForward(index < tip);
    });
  }, [router]);
  return canGoForward;
}

export function TitlebarNav({
  onBack,
  historyLocked = false,
  isFullScreen = false,
  zoomFactor = 1,
}: {
  onBack?: () => void;
  historyLocked?: boolean;
  isFullScreen?: boolean;
  zoomFactor?: number;
}) {
  const { t } = useTranslation();
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const isSidebarOpen = useUiStore(sidebarIsVisible);
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const canGoForward = useCanGoForward();
  // The brand and the arrows swap instantly with the sidebar toggle.
  const showBrand = isSidebarOpen;
  // The sidebar's minimum width is measured from the brand label, which only
  // exists once this mounts it. Nudge the sidebar's resize re-clamp so a stored
  // or default width narrower than the label grows to fit it. Fullscreen and
  // zoom move the label with the traffic-light reserve, and the window's own
  // resize fires before that lands, so nudge again once the label has moved.
  const newDesktopUi = useUiStore(newDesktopUiEnabled);
  useEffect(() => {
    if (newDesktopUi) return;
    if (showBrand) window.dispatchEvent(new Event("resize"));
  }, [newDesktopUi, showBrand, isFullScreen, zoomFactor]);
  // Interface v2: the label stays mounted while the sidebar is shut, so after
  // its first showing only fullscreen and zoom can move it. A synthetic resize
  // on every sidebar toggle woke every resize listener in the app at the
  // toggle's start.
  const brandNudged = useRef(false);
  useEffect(() => {
    if (!newDesktopUi || !showBrand || brandNudged.current) return;
    brandNudged.current = true;
    window.dispatchEvent(new Event("resize"));
  }, [newDesktopUi, showBrand]);
  const chromeKey = `${isFullScreen}:${zoomFactor}`;
  const lastChromeKey = useRef(chromeKey);
  useEffect(() => {
    if (lastChromeKey.current === chromeKey) return;
    lastChromeKey.current = chromeKey;
    if (newDesktopUi && showBrand) window.dispatchEvent(new Event("resize"));
    // showBrand is read, not a trigger: a sidebar toggle must not nudge.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chromeKey]);

  if (!isMac && !isLinux) return null;
  // Native fullscreen changes only the horizontal traffic-light reserve.
  // Sidebar and route state must never move the navigation centerline.
  const leftClass = !isMac
    ? isSidebarOpen
      ? "left-titlebar-cluster-left-linux"
      : "left-titlebar-cluster-left-linux-panel"
    : isFullScreen
      ? "left-titlebar-cluster-left-fullscreen"
      : "left-titlebar-cluster-left";
  // top-0 plus the traffic-light row height puts this row on the native
  // buttons' centreline; fullscreen has no frame, so it uses the flush row.
  const topClass = isMac ? "top-0" : "top-0.75";
  const heightClass = isMac && !isFullScreen ? "h-traffic-light-clearance" : "h-toolbar";

  // With the sidebar open the brand sits where the history arrows would be;
  // collapsed, the arrows take its place.
  const arrowsVisible = !showBrand;
  const prefersReducedMotion = useReducedMotion();

  const brandSlotRef = useRef<HTMLDivElement>(null);
  const historySlotRef = useRef<HTMLDivElement>(null);
  const swapSpringRef = useRef<SpringState | null>(null);
  const prevShowBrandRef = useRef(showBrand);
  // Drive the brand <-> history width/opacity swap on the exact same spring as
  // the sidebar without Framer Motion's per-frame `width: "auto"` measurements.
  useLayoutEffect(() => {
    const prev = prevShowBrandRef.current;
    prevShowBrandRef.current = showBrand;
    const brandSlot = brandSlotRef.current;
    const historySlot = historySlotRef.current;
    if (!brandSlot || !historySlot) return;

    const applySettled = () => {
      brandSlot.style.width = showBrand ? "auto" : "0px";
      brandSlot.style.opacity = showBrand ? "1" : "0";
      historySlot.style.width = arrowsVisible ? "auto" : "0px";
      historySlot.style.opacity = arrowsVisible ? "1" : "0";
    };

    if (prefersReducedMotion || prev === showBrand) {
      swapSpringRef.current = null;
      applySettled();
      return;
    }

    const brandW = brandSlot.scrollWidth;
    const historyW = historySlot.scrollWidth;
    if (brandW <= 0 && historyW <= 0) {
      swapSpringRef.current = null;
      applySettled();
      return;
    }

    const SPAN = 200;
    const target = showBrand ? SPAN : 0;
    if (!swapSpringRef.current) {
      swapSpringRef.current = { x: showBrand ? 0 : SPAN, v: 0 };
    }
    const spring = swapSpringRef.current;
    const springConfig = newDesktopUi ? SHELL_SPRING : SHELL_PANEL_SPRING;

    let lastBrandPx = -1;
    let lastHistPx = -1;
    let lastBrandOp = "";
    let lastHistOp = "";
    const applyFrame = () => {
      const frac = Math.max(0, Math.min(1, spring.x / SPAN));
      const nextBrandPx = Math.round(brandW * frac);
      const nextHistPx = Math.round(historyW * (1 - frac));
      const nextBrandOp = (Math.round(frac * 100) / 100).toString();
      const nextHistOp = (Math.round((1 - frac) * 100) / 100).toString();
      if (nextBrandPx !== lastBrandPx) {
        brandSlot.style.width = `${nextBrandPx}px`;
        lastBrandPx = nextBrandPx;
      }
      if (nextBrandOp !== lastBrandOp) {
        brandSlot.style.opacity = nextBrandOp;
        lastBrandOp = nextBrandOp;
      }
      if (nextHistPx !== lastHistPx) {
        historySlot.style.width = `${nextHistPx}px`;
        lastHistPx = nextHistPx;
      }
      if (nextHistOp !== lastHistOp) {
        historySlot.style.opacity = nextHistOp;
        lastHistOp = nextHistOp;
      }
    };
    applyFrame();

    let frame = 0;
    let last: number | null = null;
    const tick = (now: number) => {
      const dt = last === null ? 1 / 60 : (now - last) / 1000;
      last = now;
      const landed = stepSpring(spring, target, dt, springConfig);
      if (landed) {
        swapSpringRef.current = null;
        applySettled();
        return;
      }
      applyFrame();
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(frame);
  }, [arrowsVisible, newDesktopUi, prefersReducedMotion, showBrand]);

  // The brand sits in this fixed row, not inside the sidebar, so it does not
  // shrink when a small window caps the sidebar narrower than the label. Cap it
  // to the sidebar's right edge so it truncates instead of overlapping the tabs.
  const brandRef = useRef<HTMLSpanElement>(null);
  const [brandMaxWidth, setBrandMaxWidth] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!showBrand) return;
    const sidebar = document.querySelector<HTMLElement>('[data-slot="sidebar-container"]');
    if (!sidebar) return;
    const fit = () => {
      const brand = brandRef.current;
      if (!brand) return;
      // Layout width, not its painted right edge: the sidebar may still be sliding
      // in from off-canvas when this runs, and the slide leaves offsetWidth alone.
      const available = sidebar.offsetWidth - brand.getBoundingClientRect().left - 12;
      setBrandMaxWidth(Math.max(24, Math.floor(available)));
    };
    // Interface v2 lets the observer's report on attach do the first fit, so
    // there is no forced layout inside the toggle's task. Skip mid-sweep ticks
    // and re-fit once the sweep lands.
    if (!newDesktopUi) fit();
    let cancelSweepEnd: (() => void) | undefined;
    const onResize = () => {
      if (isShellSweeping()) {
        cancelSweepEnd?.();
        cancelSweepEnd = onShellSweepEnd(fit);
        return;
      }
      fit();
    };
    const observer = new ResizeObserver(onResize);
    observer.observe(sidebar);
    window.addEventListener("resize", onResize);
    return () => {
      cancelSweepEnd?.();
      observer.disconnect();
      window.removeEventListener("resize", onResize);
    };
  }, [showBrand, newDesktopUi]);

  return (
    <nav
      aria-label={t("shell.titlebarNavLabel")}
      className={`fixed ${topClass} ${leftClass} z-titlebar flex ${heightClass} items-center gap-1`}
      data-slot="titlebar-nav"
    >
      <TitlebarButton
        label={
          isSidebarOpen ? t("shell.collapseSidebar") : t("shell.expandSidebar")
        }
        onClick={toggleSidebar}
        shortcut="toggle-sidebar"
      >
        <PanelLeft className="size-icon-lg" aria-hidden="true" />
      </TitlebarButton>
      {/* The brand and the history arrows trade places by animating width, on the
          same spring as the sidebar, so the brand closes with the sidebar edge.
          The hidden side collapses to width 0 and is inert, so it never leaves an
          invisible no-drag hole in the window-drag region. */}
      <div className="flex items-center">
        <div
          aria-hidden={showBrand ? undefined : true}
          className="overflow-hidden"
          data-slot="titlebar-brand"
          inert={!showBrand}
          ref={brandSlotRef}
        >
          {/* Not a button on purpose. Only the label opts out of window drag (for
              the build-info tooltip); the rest of the row stays draggable. */}
          <span
            className="flex w-max select-none items-center gap-1.5 whitespace-nowrap text-base font-semibold leading-tight tracking-tight-lg text-foreground"
            data-sidebar-brand=""
            ref={brandRef}
            style={{ maxWidth: brandMaxWidth }}
          >
            <BuildInfoTooltip>
              <span className="inline-flex min-w-0 items-center gap-1.5">
                {/* Optical alignment: the baton pushes Ruto's body below the SVG box centre,
                    and "Orchestrator" has no descenders so its line box sits slightly low. */}
                <AOMascot className="h-5.5 w-5.5 shrink-0 -translate-y-[1.5px]" />
                <span className="min-w-0 truncate -translate-y-px" data-brand-label="">Orchestrator</span>
              </span>
            </BuildInfoTooltip>
          </span>
        </div>
        <div
          aria-hidden={arrowsVisible ? undefined : true}
          className="overflow-hidden"
          data-slot="titlebar-history"
          inert={!arrowsVisible}
          ref={historySlotRef}
        >
          <div className="flex items-center gap-1">
            <TitlebarButton
              disabled={!onBack && (historyLocked || !canGoBack)}
              label={t("titlebar.goBack")}
              onClick={onBack ?? (() => router.history.back())}
              shortcut="history-back"
            >
              <ArrowLeft className="size-icon-lg" aria-hidden="true" />
            </TitlebarButton>
            <TitlebarButton
              disabled={historyLocked || !canGoForward}
              label={t("titlebar.goForward")}
              onClick={() => router.history.forward()}
              shortcut="history-forward"
            >
              <ArrowRight className="size-icon-lg" aria-hidden="true" />
            </TitlebarButton>
          </div>
        </div>
      </div>
    </nav>
  );
}

function TitlebarButton({
  label,
  shortcut,
  disabled,
  tabIndex,
  onClick,
  children,
}: {
  label: string;
  shortcut: AppShortcutId;
  disabled?: boolean;
  tabIndex?: number;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="inline-flex">
          <Button
            aria-label={label}
            aria-disabled={disabled || undefined}
            className="disabled:opacity-55"
            disabled={disabled}
            onClick={onClick}
            size="icon-sm"
            style={noDragStyle}
            tabIndex={tabIndex}
            type="button"
            variant="quiet"
          >
            {children}
          </Button>
        </span>
      </TooltipTrigger>
      <TooltipContent shortcut={shortcut} side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}
