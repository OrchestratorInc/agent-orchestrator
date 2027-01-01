import { fireEvent, render as rtlRender, screen, within } from "@testing-library/react";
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

	it("shows the brand and the V2 toggle in the traffic-light row and restores history when collapsed", () => {
		const { container } = render(<TitlebarNav sidebarV2 />);
		const nav = screen.getByRole("navigation", { name: "Window navigation" });
		const brand = container.querySelector('[data-slot="titlebar-brand"]');
		expect(nav).toHaveClass("left-titlebar-cluster-left", "h-traffic-light-clearance");
		expect(within(nav).getAllByRole("button")).toEqual([screen.getByRole("button", { name: "Collapse sidebar" })]);
		expect(brand).not.toHaveAttribute("inert");
		expect(brand).toHaveTextContent("Orchestrator");
		expect(nav.lastElementChild).toContainElement(screen.getByRole("button", { name: "Collapse sidebar" }));

		fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
		expect(brand).toHaveAttribute("inert");
		expect(screen.getByRole("button", { name: "Go back" })).toBeInTheDocument();
	});

	it.each([
		["maximized", { isMaximized: true }],
		["fullscreen", { isFullScreen: true }],
	])("hides the V2 brand while the window is %s and keeps the toggle", (_state, windowState) => {
		const { container, rerender } = render(<TitlebarNav sidebarV2 {...windowState} />);
		const brand = container.querySelector('[data-slot="titlebar-brand"]');
		expect(brand).toHaveAttribute("inert");
		expect(brand).toHaveAttribute("aria-hidden", "true");
		expect(screen.getByRole("button", { name: "Collapse sidebar" })).toBeInTheDocument();

		rerender(<TooltipProvider><TitlebarNav sidebarV2 /></TooltipProvider>);
		expect(brand).not.toHaveAttribute("inert");
		expect(brand).not.toHaveAttribute("aria-hidden");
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
