import { useCanGoBack, useRouter } from "@tanstack/react-router";
import { ArrowLeft, ArrowRight, PanelLeft } from "@/components/app-icons";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useLeftSidebarV2Enabled } from "../lib/left-sidebar-v2";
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

/** Stable, so a re-render never puts back the default over the measured left. */
const V2_TOGGLE_FALLBACK_STYLE = { left: "calc(var(--sidebar-width) - 40px)" } as const;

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
  // Left sidebar v2 draws the brand in its own top row.
  const leftSidebarV2 = useLeftSidebarV2Enabled();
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
  const topClass = isMac ? "top-0" : "top-0.75";
  const heightClass = isMac ? "h-traffic-light-clearance" : "h-toolbar";

  // With the sidebar open the brand sits where the history arrows would be;
  // collapsed, the arrows take its place immediately.
  const arrowsVisible = !showBrand;

  // The brand sits in this fixed row, not inside the sidebar, so it does not
  // shrink when a small window caps the sidebar narrower than the label. Cap it
  // to the sidebar's right edge so it truncates instead of overlapping the tabs.
  const brandRef = useRef<HTMLSpanElement>(null);
  const [brandMaxWidth, setBrandMaxWidth] = useState<number | undefined>(undefined);
  useEffect(() => {
    if (!showBrand || leftSidebarV2) return;
    const sidebar = document.querySelector<HTMLElement>('[data-slot="sidebar-container"]');
    if (!sidebar) return;
    let lastSidebarWidth = -1;
    const fit = (sidebarWidth: number) => {
      const brand = brandRef.current;
      if (!brand || sidebarWidth <= 0) return;
      if (sidebarWidth === lastSidebarWidth) return;
      lastSidebarWidth = sidebarWidth;
      const available = sidebarWidth - brand.getBoundingClientRect().left - 12;
      setBrandMaxWidth(Math.max(24, Math.floor(available)));
    };
    fit(sidebar.offsetWidth);
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.borderBoxSize?.[0]?.inlineSize ?? sidebar.offsetWidth;
      fit(width);
    });
    observer.observe(sidebar);
    return () => {
      observer.disconnect();
    };
  }, [isFullScreen, showBrand, zoomFactor, leftSidebarV2]);

  // The sidebar's width variable is written to the sidebar's own elements, not
  // to this row, so v2's toggle reads the sidebar's width from the element. It
  // writes its own left straight from the observer, not through React state: the
  // observer runs in the frame the sidebar resized, before paint, so the toggle
  // moves in that frame instead of a render behind the drag.
  const v2NavRef = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    if (!leftSidebarV2 || !showBrand) return;
    const nav = v2NavRef.current;
    const sidebar = document.querySelector<HTMLElement>('[data-slot="sidebar-container"]');
    if (!nav || !sidebar) return;
    const place = (width: number) => {
      if (width > 0) nav.style.left = `${Math.round(width) - 40}px`;
    };
    place(sidebar.offsetWidth);
    // The observer's own size, so a drag forces no extra layout read.
    const observer = new ResizeObserver((entries) => {
      place(entries[0]?.borderBoxSize?.[0]?.inlineSize ?? sidebar.offsetWidth);
    });
    observer.observe(sidebar);
    return () => observer.disconnect();
  }, [leftSidebarV2, showBrand]);

  // Left sidebar v2, open: only the toggle, lined up over the sidebar's Search
  // button (the sidebar header's 12px inset, then the 28px button). The brand
  // is the sidebar's own top row, and the arrows wait for the sidebar to shut.
  // Until the sidebar is measured it sits at the default width.
  if (leftSidebarV2 && showBrand) {
    return (
      <nav
        aria-label={t("shell.titlebarNavLabel")}
        className={`fixed ${topClass} z-titlebar flex ${heightClass} items-center`}
        data-slot="titlebar-nav"
        ref={v2NavRef}
        // Until the sidebar is measured; the effect above then owns it.
        style={V2_TOGGLE_FALLBACK_STYLE}
      >
        <TitlebarButton label={t("shell.collapseSidebar")} onClick={toggleSidebar} shortcut="toggle-sidebar">
          <PanelLeft className="size-icon-md" aria-hidden="true" />
        </TitlebarButton>
      </nav>
    );
  }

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
        <PanelLeft className="size-icon-md" aria-hidden="true" />
      </TitlebarButton>
      {/* The brand and the history arrows trade places instantly with the sidebar.
          The hidden side collapses to width 0 and is inert, so it never leaves an
          invisible no-drag hole in the window-drag region. */}
      <div className="flex items-center">
        <div
          aria-hidden={showBrand ? undefined : true}
          className="overflow-hidden"
          data-slot="titlebar-brand"
          inert={!showBrand}
          style={{ width: showBrand ? "auto" : "0px", opacity: showBrand ? 1 : 0 }}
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
          style={{ width: arrowsVisible ? "auto" : "0px", opacity: arrowsVisible ? 1 : 0 }}
        >
          <div className="flex items-center gap-1">
            <TitlebarButton
              disabled={!onBack && (historyLocked || !canGoBack)}
              label={t("titlebar.goBack")}
              onClick={onBack ?? (() => router.history.back())}
              shortcut="history-back"
            >
              <ArrowLeft className="size-icon-md" aria-hidden="true" />
            </TitlebarButton>
            <TitlebarButton
              disabled={historyLocked || !canGoForward}
              label={t("titlebar.goForward")}
              onClick={() => router.history.forward()}
              shortcut="history-forward"
            >
              <ArrowRight className="size-icon-md" aria-hidden="true" />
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
