import { readFileSync } from "node:fs";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "./ui/tooltip";

const { navigateMock } = vi.hoisted(() => ({
  navigateMock: vi.fn(),
}));

vi.mock("@tanstack/react-router", () => ({
  useNavigate: () => navigateMock,
  useRouter: () => ({
    history: {
      back: vi.fn(),
      forward: vi.fn(),
      location: { state: { __TSR_index: 0 } },
      subscribe: () => () => undefined,
    },
  }),
  useCanGoBack: () => false,
}));

describe("WindowTitlebar", () => {
  let actionMock: (action: string) => Promise<void>;
  const platformDescriptor = Object.getOwnPropertyDescriptor(
    navigator,
    "platform",
  );

  async function loadWindowTitlebar(platform = "Win32") {
    vi.resetModules();
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: platform,
    });
    return import("./WindowTitlebar");
  }

  beforeEach(() => {
    navigateMock.mockReset();
    actionMock = vi.fn(async (_action: string) => undefined);
    window.ao!.menu.action = actionMock;
    document.documentElement.removeAttribute("style");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (platformDescriptor) {
      Object.defineProperty(navigator, "platform", platformDescriptor);
    } else {
      Reflect.deleteProperty(navigator, "platform");
    }
  });

  it("leaves minimize, maximize and close to the native caption", async () => {
    const { WindowTitlebar } = await loadWindowTitlebar();
    render(<TooltipProvider><WindowTitlebar /></TooltipProvider>);
    expect(screen.getByRole("button", { name: "Application menu" })).toBeVisible();
    for (const name of ["Minimize", "Maximize / Restore", "Close"]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it.each(["Win32", "Linux x86_64"])("keeps every control in one order on %s, sidebar open or closed", async (platform) => {
    const { WindowTitlebar } = await loadWindowTitlebar(platform);
    const { useUiStore } = await import("../stores/ui-store");
    const names = () => screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"));
    useUiStore.setState({ isSidebarOpen: true });
    render(<TooltipProvider><WindowTitlebar /></TooltipProvider>);
    expect(names()).toEqual(["Application menu", "Collapse sidebar", "Go back", "Go forward"]);
    await userEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
    expect(names()).toEqual(["Application menu", "Expand sidebar", "Go back", "Go forward"]);
  });

  it("opens the app menu with F10, except from a terminal or behind a modal", async () => {
    const { WindowTitlebar } = await loadWindowTitlebar();
    const { container } = render(<TooltipProvider><WindowTitlebar /></TooltipProvider>);
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    document.body.appendChild(terminal);

    fireEvent.keyDown(terminal, { key: "F10" });
    fireEvent.keyDown(document.body, { key: "F10", shiftKey: true });
    container.setAttribute("aria-hidden", "true");
    fireEvent.keyDown(document.body, { key: "F10" });
    container.removeAttribute("aria-hidden");
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.keyDown(document.body, { key: "F10" });
    await userEvent.click(await screen.findByRole("menuitem", { name: "Quit Orchestrator Completely" }));
    expect(actionMock).toHaveBeenCalledWith("app.quit");
    terminal.remove();
  });

  it.each([false, true])("shows shell debugging actions only in development: %s", async (development) => {
    vi.stubEnv("DEV", development);
    const { WindowTitlebar } = await loadWindowTitlebar();
    render(<TooltipProvider><WindowTitlebar /></TooltipProvider>);
    await userEvent.click(screen.getByRole("button", { name: "Application menu" }));
    await userEvent.click(screen.getByRole("menuitem", { name: "View" }));
    expect(await screen.findByRole("menuitem", { name: /Zoom In/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /Reload/ }) !== null).toBe(development);
    expect(screen.queryByRole("menuitem", { name: /DevTools/ }) !== null).toBe(development);
  });

  it("enables Settings Back without route history and restores its unavailable state on close", async () => {
    const { WindowTitlebar } = await loadWindowTitlebar();
    const onBack = vi.fn();
    const { rerender } = render(<TooltipProvider><WindowTitlebar onBack={onBack} /></TooltipProvider>);
    const back = screen.getByRole("button", { name: "Go back" });
    expect(back).not.toHaveAttribute("aria-disabled");
    await userEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
    rerender(<TooltipProvider><WindowTitlebar /></TooltipProvider>);
    expect(back).toHaveAttribute("aria-disabled", "true");
    back.focus();
    expect(back).toHaveFocus();
  });

  it("renders nothing on macOS", async () => {
    const { WindowTitlebar } = await loadWindowTitlebar("MacIntel");
    const { container } = render(<TooltipProvider><WindowTitlebar /></TooltipProvider>);
    expect(container).toBeEmptyDOMElement();
  });

  it("does not report shell focus from the portaled browser address bar", async () => {
    const { WindowTitlebar } = await loadWindowTitlebar();

    const notifyShellFocus = vi.fn();
    window.ao!.menu.notifyShellFocus = notifyShellFocus;

    const { unmount } = render(
      <TooltipProvider>
        <WindowTitlebar />
      </TooltipProvider>,
    );

    // The docked omnibox is portaled into the inspector header, outside the
    // browser-panel div — focusing it must not clear the browser shortcut
    // target or the next ⌘T/⌘W opens/closes a terminal instead of a tab.
    const addressBar = document.createElement("div");
    addressBar.setAttribute("data-testid", "browser-address-bar");
    const input = document.createElement("input");
    addressBar.appendChild(input);
    document.body.appendChild(addressBar);

    input.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    addressBar.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(notifyShellFocus).not.toHaveBeenCalled();

    const shellSurface = document.createElement("div");
    document.body.appendChild(shellSurface);
    shellSurface.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    expect(notifyShellFocus).toHaveBeenCalledTimes(1);

    addressBar.remove();
    shellSurface.remove();
    unmount();
  });

  it("keeps popouts below the titlebar and leaves window dragging to Windows", () => {
    const css = readFileSync("src/renderer/styles.css", "utf8");

    expect(css).toContain("width: env(titlebar-area-width,");
    expect(css).toMatch(
      /html\[data-native-browser-composition="true"\]\[data-ao-platform="win32"\] \.browser-popout-overlay,\s*html\[data-native-browser-composition="true"\]\[data-ao-platform="win32"\] \.files-popout-overlay\s*{\s*top: var\(--size-window-titlebar\);/s,
    );
    expect(css).toMatch(
      /html\[data-shell-windows\] body > \.browser-popout-overlay,\s*html\[data-shell-windows\] body > \.files-popout-overlay\s*{\s*top: var\(--size-window-titlebar\);/s,
    );
    expect(css).toMatch(
      /\.platform-windows,\s*\.platform-linux\s*{\s*--size-center-panel-inset: 8px;\s*--size-center-panel-inline-inset: 8px;\s*--size-center-panel-bottom-inset: 8px;/s,
    );
    expect(css).toMatch(
      /\.platform-linux \.browser-popout-overlay,\s*\.platform-linux \.files-popout-overlay\s*{\s*top: var\(--size-window-titlebar\);/s,
    );
    expect(css).toMatch(/\.platform-windows \.window-titlebar\s*{[^}]*-webkit-app-region: drag;/s);
    expect(css).not.toMatch(/\n\.window-titlebar\s*{[^}]*-webkit-app-region: drag;/s);
  });
});
