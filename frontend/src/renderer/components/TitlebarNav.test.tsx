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
		useUiStore.setState({ isSidebarOpen: true });
	});

	it("keeps the toggle and the history arrows beside the traffic lights while the sidebar is shut", () => {
		useUiStore.setState({ isSidebarOpen: false });
		const { container, rerender } = render(<TitlebarNav />);
		const nav = screen.getByRole("navigation", { name: "Window navigation" });
		expect(nav).toHaveAttribute("data-slot", "titlebar-nav");
		expect(nav).toHaveClass("top-0", "h-traffic-light-clearance", "left-titlebar-cluster-left");
		rerender(<TooltipProvider><TitlebarNav isFullScreen /></TooltipProvider>);
		expect(nav).toHaveClass("top-0", "h-toolbar", "left-titlebar-cluster-left-fullscreen");
		expect(container.querySelector('[data-slot="titlebar-history"]')?.hasAttribute("aria-hidden")).toBe(false);
		expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Go back" })).toBeDisabled();
	});

	it("leaves only the toggle, at the sidebar's right end, while the sidebar is open", () => {
		const { container, rerender } = render(<TitlebarNav />);
		const nav = screen.getByRole("navigation", { name: "Window navigation" });
		expect(nav).toHaveAttribute("data-slot", "titlebar-nav");
		// The brand is the sidebar's own top row, and the arrows wait for the sidebar to shut.
		expect(container.querySelector("[data-brand-label]")).toBeNull();
		expect(container.querySelector('[data-slot="titlebar-history"]')).toBeNull();
		expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeInTheDocument();
		expect(nav).toHaveClass("top-0", "h-traffic-light-clearance");
		expect(nav).not.toHaveClass("left-titlebar-cluster-left");
		expect(nav.style.left).toBe("calc(var(--sidebar-width) - 40px)");
		rerender(<TooltipProvider><TitlebarNav isFullScreen /></TooltipProvider>);
		expect(nav).toHaveClass("top-0", "h-toolbar");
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
