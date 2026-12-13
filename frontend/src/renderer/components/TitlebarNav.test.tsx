import { fireEvent, render as rtlRender, screen } from "@testing-library/react";
import type { ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useUiStore } from "../stores/ui-store";
import { TitlebarNav } from "./TitlebarNav";
import { TooltipProvider } from "./ui/tooltip";

function render(ui: ReactElement) {
	return rtlRender(<TooltipProvider>{ui}</TooltipProvider>);
}

const { history } = vi.hoisted(() => ({
	history: {
		back: vi.fn(),
		forward: vi.fn(),
		location: { state: { __TSR_index: 0 } },
		subscribe: vi.fn(() => () => undefined),
	},
}));

vi.mock("@tanstack/react-router", () => ({
	useCanGoBack: () => false,
	useNavigate: () => vi.fn(),
	useRouter: () => ({ history }),
}));

vi.mock("../lib/platform", () => ({
	isLinuxPlatform: () => false,
	isMacPlatform: () => true,
}));

describe("TitlebarNav", () => {
	beforeEach(() => {
		useUiStore.setState({ isSidebarOpen: true, developerMode: false, leftSidebarV2: false });
	});

	it.each([false, true])("keeps the same header row with sidebar open=%s", (open) => {
		useUiStore.setState({ isSidebarOpen: open });
		const { container, rerender } = render(<TitlebarNav />);
		const nav = screen.getByRole("navigation", { name: "Window navigation" });
		expect(nav).toHaveAttribute("data-slot", "titlebar-nav");
		if (open) expect(nav).toContainElement(container.querySelector("[data-brand-label]"));
		expect(nav).toHaveClass("top-0", "h-traffic-light-clearance", "left-titlebar-cluster-left");
		rerender(<TooltipProvider><TitlebarNav isFullScreen /></TooltipProvider>);
		expect(nav).toHaveClass("top-0", "h-traffic-light-clearance", "left-titlebar-cluster-left-fullscreen");
		// The brand and the history arrows trade places; the hidden one is inert and
		// aria-hidden (it collapses to width 0 rather than unmounting).
		const brand = container.querySelector('[data-slot="titlebar-brand"]');
		const history = container.querySelector('[data-slot="titlebar-history"]');
		expect(brand?.hasAttribute("aria-hidden")).toBe(!open);
		expect(history?.hasAttribute("aria-hidden")).toBe(open);
		if (!open) expect(screen.getByRole("button", { name: "Go back" })).toBeDisabled();
	});

	it("places Left sidebar v2's toggle from the sidebar's own width, so a resized or restored width moves it", () => {
		useUiStore.setState({ developerMode: true, leftSidebarV2: true });
		const sidebar = document.createElement("div");
		sidebar.setAttribute("data-slot", "sidebar-container");
		Object.defineProperty(sidebar, "offsetWidth", { configurable: true, value: 320 });
		document.body.append(sidebar);
		try {
			render(<TitlebarNav />);
			expect(screen.getByRole("navigation", { name: "Window navigation" }).style.left).toBe("280px");
		} finally {
			sidebar.remove();
		}
	});

	it("leaves only the toggle, at the sidebar's right end, while Left sidebar v2 is on and the sidebar is open", () => {
		useUiStore.setState({ developerMode: true, leftSidebarV2: true });
		const { container, rerender } = render(<TitlebarNav />);
		const nav = screen.getByRole("navigation", { name: "Window navigation" });
		// The brand is the sidebar's own top row, and the arrows wait for the sidebar to shut.
		expect(container.querySelector("[data-brand-label]")).toBeNull();
		expect(container.querySelector('[data-slot="titlebar-history"]')).toBeNull();
		expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeInTheDocument();
		expect(nav).not.toHaveClass("left-titlebar-cluster-left");
		expect(nav.style.left).toBe("calc(var(--sidebar-width) - 40px)");
		// Shut, it is the usual cluster beside the traffic lights.
		useUiStore.setState({ isSidebarOpen: false });
		rerender(<TooltipProvider><TitlebarNav /></TooltipProvider>);
		expect(screen.getByRole("navigation", { name: "Window navigation" })).toHaveClass("left-titlebar-cluster-left");
		expect(screen.getByRole("button", { name: "Go back" })).toBeInTheDocument();
	});

	it("keeps the brand in the titlebar when Left sidebar v2 is switched on without Developer mode", () => {
		useUiStore.setState({ developerMode: false, leftSidebarV2: true });
		const { container } = render(<TitlebarNav />);
		expect(container.querySelector("[data-brand-label]")).not.toBeNull();
	});

	it("nudges the sidebar re-clamp when fullscreen or zoom moves the brand", () => {
		const onResize = vi.fn();
		window.addEventListener("resize", onResize);
		const { rerender } = render(<TitlebarNav />);
		expect(onResize).toHaveBeenCalledTimes(1);
		rerender(<TooltipProvider><TitlebarNav isFullScreen /></TooltipProvider>);
		expect(onResize).toHaveBeenCalledTimes(2);
		rerender(<TooltipProvider><TitlebarNav zoomFactor={1.25} /></TooltipProvider>);
		expect(onResize).toHaveBeenCalledTimes(3);
		// No brand to fit while the sidebar is closed.
		useUiStore.setState({ isSidebarOpen: false });
		rerender(<TooltipProvider><TitlebarNav isFullScreen zoomFactor={1.25} /></TooltipProvider>);
		expect(onResize).toHaveBeenCalledTimes(3);
		// The change while closed is fitted once the sidebar opens again.
		useUiStore.setState({ isSidebarOpen: true });
		rerender(<TooltipProvider><TitlebarNav isFullScreen zoomFactor={1.25} /></TooltipProvider>);
		expect(onResize).toHaveBeenCalledTimes(4);
		// A plain toggle with nothing moved does not nudge.
		useUiStore.setState({ isSidebarOpen: false });
		rerender(<TooltipProvider><TitlebarNav isFullScreen zoomFactor={1.25} /></TooltipProvider>);
		useUiStore.setState({ isSidebarOpen: true });
		rerender(<TooltipProvider><TitlebarNav isFullScreen zoomFactor={1.25} /></TooltipProvider>);
		expect(onResize).toHaveBeenCalledTimes(4);
		window.removeEventListener("resize", onResize);
	});

	it("enables Settings Back even on home without route history", () => {
		useUiStore.setState({ isSidebarOpen: false });
		const onBack = vi.fn();
		history.back.mockClear();
		const { rerender } = render(<TitlebarNav historyLocked onBack={onBack} />);
		const back = screen.getByRole("button", { name: "Go back" });
		expect(back).toBeEnabled();
		fireEvent.click(back);
		expect(onBack).toHaveBeenCalledTimes(1);
		expect(history.back).not.toHaveBeenCalled();
		rerender(<TooltipProvider><TitlebarNav historyLocked /></TooltipProvider>);
		expect(back).toBeDisabled();
	});
});
