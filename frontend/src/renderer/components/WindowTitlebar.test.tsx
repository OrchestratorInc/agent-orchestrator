import { readFileSync } from "node:fs";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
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

vi.mock("./TitlebarNav", () => ({
  useCanGoForward: () => false,
}));

describe("WindowTitlebar", () => {
  let actionMock: (action: string) => Promise<void>;
  let windowsTitlebar: typeof import("./WindowTitlebar");
  const platformDescriptor = Object.getOwnPropertyDescriptor(
    navigator,
    "platform",
  );

  async function loadWindowTitlebar(platform = "Win32") {
    Object.defineProperty(navigator, "platform", {
      configurable: true,
      value: platform,
    });
    if (platform === "Win32" && windowsTitlebar) return windowsTitlebar;
    vi.resetModules();
    return import("./WindowTitlebar");
  }

  // Cold Vite transforms belong to setup, not the first interaction's timeout.
  beforeAll(async () => {
    windowsTitlebar = await loadWindowTitlebar();
  }, 60_000);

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

  it("renders custom Windows controls and dispatches window actions", async () => {
    const { WindowTitlebar } = await loadWindowTitlebar();

    render(
      <TooltipProvider>
        <WindowTitlebar />
      </TooltipProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Minimize" }));
    await userEvent.click(
      screen.getByRole("button", { name: "Maximize / Restore" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Close" }));

    expect(actionMock).toHaveBeenNthCalledWith(1, "window.minimize");
    expect(actionMock).toHaveBeenNthCalledWith(2, "window.maximize");
    expect(actionMock).toHaveBeenNthCalledWith(3, "window.close");
  });

  it("shows only View and Help in the top menu", async () => {
    const { WindowTitlebar } = await loadWindowTitlebar();

    render(
      <TooltipProvider>
        <WindowTitlebar />
      </TooltipProvider>,
    );

    expect(screen.getByRole("button", { name: "View" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Help" })).toBeInTheDocument();
    // Named, so it is told apart from the titlebar's other navigation landmark.
    expect(screen.getByRole("navigation", { name: "Menu bar" })).toContainElement(screen.getByRole("button", { name: "View" }));
    expect(
      screen.queryByRole("button", { name: "File" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Edit" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Window" }),
    ).not.toBeInTheDocument();
  });

  it.each([false, true])("shows shell debugging actions only in development: %s", async (development) => {
    vi.stubEnv("DEV", development);
    const { WindowTitlebar } = await loadWindowTitlebar();
    render(<TooltipProvider><WindowTitlebar /></TooltipProvider>);
    await userEvent.click(screen.getByRole("button", { name: "View" }));
    expect(screen.queryByRole("menuitem", { name: /Reload/ }) !== null).toBe(development);
    expect(screen.queryByRole("menuitem", { name: /DevTools/ }) !== null).toBe(development);
    expect(screen.getByRole("menuitem", { name: /Zoom In/ })).toBeInTheDocument();
  });

  it("renders the back and forward navigation buttons", async () => {
    const { WindowTitlebar } = await loadWindowTitlebar();

    render(
      <TooltipProvider>
        <WindowTitlebar />
      </TooltipProvider>,
    );

    expect(screen.getByRole("button", { name: "Go back" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Go forward" }),
    ).toBeInTheDocument();
  });

  it("enables Settings Back without route history and restores its disabled state on close", async () => {
    const { WindowTitlebar } = await loadWindowTitlebar();
    const onBack = vi.fn();
    const { rerender } = render(<TooltipProvider><WindowTitlebar onBack={onBack} /></TooltipProvider>);
    const back = screen.getByRole("button", { name: "Go back" });
    expect(back).toBeEnabled();
    await userEvent.click(back);
    expect(onBack).toHaveBeenCalledTimes(1);
    rerender(<TooltipProvider><WindowTitlebar /></TooltipProvider>);
    expect(back).toBeDisabled();
  });

  it("switches the maximize control to a restore icon when the window is maximized", async () => {
    let reportMaximized: ((maximized: boolean) => void) | undefined;
    window.ao!.window.isMaximized = vi.fn().mockResolvedValue(false);
    window.ao!.window.onMaximized = (listener) => {
      reportMaximized = listener;
      return () => undefined;
    };
    const { WindowTitlebar } = await loadWindowTitlebar();

    render(
      <TooltipProvider>
        <WindowTitlebar />
      </TooltipProvider>,
    );
    const maximizeButton = screen.getByRole("button", {
      name: "Maximize / Restore",
    });
    await waitFor(() =>
      expect(maximizeButton.querySelector(".icon-square")).not.toBeNull(),
    );

    reportMaximized?.(true);
    await waitFor(() =>
      expect(maximizeButton.querySelector(".icon-copy")).not.toBeNull(),
    );
  });

  it.each(["Linux x86_64", "MacIntel"])(
    "does not render Windows controls on %s",
    async (platform) => {
      const { WindowTitlebar } = await loadWindowTitlebar(platform);

      const { container } = render(
        <TooltipProvider>
          <WindowTitlebar />
        </TooltipProvider>,
      );

      expect(container).toBeEmptyDOMElement();
      expect(actionMock).not.toHaveBeenCalled();
    },
  );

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

  it("keeps Windows spacing and overlays scoped to Windows", () => {
    const css = readFileSync("src/renderer/styles.css", "utf8");
    const tokens = readFileSync("src/styles/tokens.css", "utf8");

    expect(css).toContain(".platform-windows .window-titlebar__controls");
    expect(css).toMatch(
      /html\[data-native-browser-composition="true"\]\[data-ao-platform="win32"\] \.browser-popout-overlay,\s*html\[data-native-browser-composition="true"\]\[data-ao-platform="win32"\] \.files-popout-overlay\s*{\s*top: var\(--size-window-titlebar\);/s,
    );
    expect(css).toMatch(
      /html\[data-shell-windows\] body > \.browser-popout-overlay,\s*html\[data-shell-windows\] body > \.files-popout-overlay\s*{\s*top: var\(--size-window-titlebar\);/s,
    );
    expect(css).toMatch(
      /\.platform-windows\s*{\s*--size-center-panel-inset: 8px;\s*--size-center-panel-inline-inset: 8px;\s*--size-center-panel-bottom-inset: 8px;/s,
    );
    expect(css).toMatch(
      /\.platform-linux \.browser-popout-overlay,\s*\.platform-linux \.files-popout-overlay\s*{\s*top: var\(--size-shell-topbar\);/s,
    );
    expect(tokens).toMatch(
      /--size-center-panel-inset: 24px;\s*--size-center-panel-inline-inset: 16px;\s*--size-center-panel-bottom-inset: 14px;/s,
    );
    expect(tokens).toContain("--size-titlebar-content-offset-linux");
    expect(css).toContain(".center-panel-shell--titlebar-clearance-linux .center-panel-titlebar");
  });
});
