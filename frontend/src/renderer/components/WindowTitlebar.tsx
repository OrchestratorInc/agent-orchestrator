import { useCanGoBack, useRouter } from "@tanstack/react-router";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ArrowRight, Menu, PanelLeft } from "@/components/app-icons";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { AppShortcutId } from "../../shared/shortcuts";
import { runAppShortcut, TERMINAL_SELECTOR } from "../hooks/useAppShortcut";
import { isLinuxPlatform, isWindowsPlatform } from "../lib/platform";
import { sidebarIsVisible, useUiStore } from "../stores/ui-store";
import { useCanGoForward } from "./TitlebarNav";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import { Pressable } from "./ui/pressable";
import { Tooltip, TooltipContent, TooltipTrigger, useShortcutKeys } from "./ui/tooltip";

const hasWindowTitlebar = isWindowsPlatform() || isLinuxPlatform();

// Dispatch a native-menu action to the main process (see menu:action in main.ts).
const act = (action: string) => () => {
  void window.ao?.menu?.action(action);
};

function MenuShortcut({ id }: { id: AppShortcutId }) {
  const keys = useShortcutKeys(id);
  return keys ? <DropdownMenuShortcut>{keys.join("+")}</DropdownMenuShortcut> : null;
}

function AppMenu() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openGlobalSettings = useUiStore((state) => state.openGlobalSettings);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "F10" || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
      if (event.defaultPrevented || event.repeat) return;
      if (event.target instanceof Element && event.target.closest(TERMINAL_SELECTOR)) return;
      // A modal dialog or onboarding makes the titlebar inert; F10 must not reach past it.
      if (triggerRef.current?.closest('[inert], [aria-hidden="true"]')) return;
      event.preventDefault();
      setOpen((current) => !current);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Pressable
              aria-keyshortcuts="F10"
              aria-label={t("titlebar.appMenu")}
              className="window-titlebar__button window-titlebar__button--menu"
              ref={triggerRef}
            >
              <Menu aria-hidden="true" className="size-icon-md" />
            </Pressable>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent keys={["F10"]} side="bottom">{t("titlebar.appMenu")}</TooltipContent>
      </Tooltip>
      <DropdownMenuContent
        align="start"
        className="min-w-52"
        data-browser-native-overlay="true"
        data-window-titlebar-menu=""
        sideOffset={4}
      >
        <DropdownMenuItem onSelect={() => window.setTimeout(() => runAppShortcut({ id: "new-session" }), 0)}>
          {t("shell.newTask")}
          <MenuShortcut id="new-session" />
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => openGlobalSettings()}>
          {t("shell.settings")}
          <MenuShortcut id="open-settings" />
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{t("titlebar.view")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-52" data-browser-native-overlay="true" data-window-titlebar-menu="">
            {import.meta.env.DEV && (
              <>
                <DropdownMenuItem onSelect={act("view.reload")}>
                  {t("titlebar.reload")}
                  <DropdownMenuShortcut>Ctrl+R</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={act("view.devtools")}>
                  {t("titlebar.devtools")}
                  <DropdownMenuShortcut>Ctrl+Shift+I</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
              </>
            )}
            <DropdownMenuItem onSelect={act("view.zoomIn")}>{t("titlebar.zoomIn")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={act("view.zoomOut")}>{t("titlebar.zoomOut")}</DropdownMenuItem>
            <DropdownMenuItem onSelect={act("view.zoomReset")}>{t("titlebar.zoomReset")}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={act("view.fullscreen")}>
              {t("titlebar.fullscreen")}
              <DropdownMenuShortcut>F11</DropdownMenuShortcut>
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>{t("titlebar.help")}</DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-52" data-browser-native-overlay="true" data-window-titlebar-menu="">
            <DropdownMenuItem onSelect={act("help.shortcuts")}>
              {t("settings.keyboardShortcuts")}
              <MenuShortcut id="keyboard-shortcuts" />
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={act("help.about")}>{t("titlebar.about")}</DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={act("app.quit")}>{t("tray.quit")}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function TitlebarButton({
  label,
  shortcut,
  unavailable = false,
  onClick,
  children,
}: {
  label: string;
  shortcut: AppShortcutId;
  unavailable?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Pressable
          aria-disabled={unavailable || undefined}
          aria-label={label}
          className="window-titlebar__button"
          onClick={unavailable ? undefined : onClick}
        >
          {children}
        </Pressable>
      </TooltipTrigger>
      <TooltipContent shortcut={shortcut} side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

export function WindowTitlebar({ onBack }: { onBack?: () => void }) {
  const { t } = useTranslation();
  const toggleSidebar = useUiStore((state) => state.toggleSidebar);
  const isSidebarOpen = useUiStore(sidebarIsVisible);
  const router = useRouter();
  const canGoBack = useCanGoBack();
  const canGoForward = useCanGoForward();
  // Tell main when a non-browser shell surface is used. BrowserPanel reports
  // its own interactions separately; the titlebar menu intentionally preserves
  // the previous target so its actions still apply to the underlying panel.
  useEffect(() => {
    const onShellUse = (event: Event) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest(".window-titlebar, [data-window-titlebar-menu]")) return;
      if (target?.closest('[data-testid="browser-panel"]')) return;
      // The docked omnibox is portaled into the inspector header, outside the
      // browser-panel div — but focusing/clicking it is still browser use. If it
      // reported shell focus, main would drop the browser shortcut target and the
      // next ⌘T/⌘W would open/close a terminal instead of a browser tab.
      if (target?.closest('[data-testid="browser-address-bar"], .browser-panel__topbar-host')) return;
      void window.ao?.menu?.notifyShellFocus();
    };
    document.addEventListener("focusin", onShellUse);
    document.addEventListener("pointerdown", onShellUse, true);
    return () => {
      document.removeEventListener("focusin", onShellUse);
      document.removeEventListener("pointerdown", onShellUse, true);
    };
  }, []);

  if (!hasWindowTitlebar) return null;

  return (
    <header className="window-titlebar">
      <AppMenu />
      <TitlebarButton
        label={isSidebarOpen ? t("shell.collapseSidebar") : t("shell.expandSidebar")}
        onClick={toggleSidebar}
        shortcut="toggle-sidebar"
      >
        <PanelLeft aria-hidden="true" className="size-icon-md" />
      </TitlebarButton>
      <TitlebarButton
        label={t("titlebar.goBack")}
        onClick={onBack ?? (() => router.history.back())}
        shortcut="history-back"
        unavailable={!onBack && !canGoBack}
      >
        <ArrowLeft aria-hidden="true" className="size-icon-md" />
      </TitlebarButton>
      <TitlebarButton
        label={t("titlebar.goForward")}
        onClick={() => router.history.forward()}
        shortcut="history-forward"
        unavailable={!canGoForward}
      >
        <ArrowRight aria-hidden="true" className="size-icon-md" />
      </TitlebarButton>
    </header>
  );
}
