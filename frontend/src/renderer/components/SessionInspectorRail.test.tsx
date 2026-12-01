import { act, fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { SessionInspectorRail, inspectorSizing } from "./SessionInspectorRail";

vi.mock("motion/react", () => ({ useReducedMotion: () => false }));

describe("SessionInspectorRail session navigation", () => {
	const splitRef = createRef<HTMLDivElement>();
	const rail = (sessionKey: string, isOpen: boolean) => <SessionInspectorRail
		sessionKey={sessionKey}
		isOpen={isOpen}
		settledClosed={!isOpen}
		sizing={inspectorSizing("summary")}
		splitRef={splitRef}
	><input aria-label="Inspector draft" defaultValue="preserved" /></SessionInspectorRail>;

	it.each([[false, true], [true, false], [true, true], [false, false]])(
		"restores %s → %s across sessions without animating or remounting content",
		(from, to) => {
			const { rerender, container } = render(rail("first", from));
			const draft = screen.getByLabelText("Inspector draft");
			rerender(rail("second", to));
			expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-motion", "instant");
			expect(container.querySelector('[data-slot="inspector-gap"]')).toHaveAttribute("data-motion", "instant");
			expect(screen.getByLabelText("Inspector draft")).toBe(draft);
			expect(draft).toHaveValue("preserved");
			// Background updates must not re-enable the route transition.
			rerender(rail("second", to));
			expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-motion", "instant");
		},
	);

	it("animates explicit toggles in the current session, then snaps on navigation", () => {
		const { rerender, container } = render(rail("first", false));
		rerender(rail("first", true));
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-motion", "animated");
		expect(container.querySelector('[data-slot="inspector-gap"]')).toHaveAttribute("data-motion", "animated");
		rerender(rail("first", false));
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-motion", "animated");
		rerender(rail("second", true));
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-motion", "instant");
		rerender(rail("second", false));
		expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-motion", "animated");
	});

	it("settles a close from session navigation before paint", () => {
		const onClose = vi.fn();
		const closing = (sessionKey: string, isOpen: boolean) => <SessionInspectorRail
			sessionKey={sessionKey}
			isOpen={isOpen}
			settledClosed={false}
			onCloseAnimationComplete={onClose}
			sizing={inspectorSizing("summary")}
			splitRef={splitRef}
		>content</SessionInspectorRail>;
		const { rerender } = render(closing("first", true));
		rerender(closing("second", false));
		expect(onClose).toHaveBeenCalledTimes(1);
	});

	// Frames run only when the test flushes them, each 1/60 s after the last.
	function manualFrames() {
		let queue: FrameRequestCallback[] = [];
		let now = 0;
		const request = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			queue.push(callback);
			return queue.length;
		});
		const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => { queue = []; });
		return {
			flush(count: number) {
				for (let i = 0; i < count && queue.length > 0; i += 1) {
					const run = queue;
					queue = [];
					now += 1000 / 60;
					act(() => { for (const callback of run) callback(now); });
				}
			},
			restore() {
				request.mockRestore();
				cancel.mockRestore();
			},
		};
	}
	const sized = (gap: HTMLElement, panel: HTMLElement) => {
		const rect = (width: number) => ({ width, height: 0, x: 0, y: 0, top: 0, left: 0, right: width, bottom: 0, toJSON: () => ({}) }) as DOMRect;
		panel.getBoundingClientRect = () => rect(500);
		gap.getBoundingClientRect = () => rect(Number.parseFloat(gap.style.width) || 0);
	};
	const toggling = (isOpen: boolean, onClose = vi.fn()) => <SessionInspectorRail
		sessionKey="first"
		isOpen={isOpen}
		settledClosed={false}
		onCloseAnimationComplete={onClose}
		sizing={inspectorSizing("summary")}
		splitRef={splitRef}
	><span data-testid="inspector-child">content</span></SessionInspectorRail>;

	it("sweeps a clip with the gap while a toggle animates, never moving the panel", () => {
		const frames = manualFrames();
		try {
			const { rerender, container } = render(rail("first", false));
			const gap = container.querySelector<HTMLElement>('[data-slot="inspector-gap"]')!;
			const panel = screen.getByTestId("panel-inspector");
			sized(gap, panel);
			rerender(rail("first", true));
			expect(gap.style.width).toBe("0px");
			expect(panel.style.clipPath).toBe("inset(0 0 0 500px)");
			frames.flush(6);
			const opened = Number.parseFloat(gap.style.width);
			expect(opened).toBeGreaterThan(0);
			expect(opened).toBeLessThan(500);
			expect(panel.style.clipPath).toBe(`inset(0 0 0 ${500 - opened}px)`);
			expect(panel.style.transform).toBe("");
			frames.flush(120);
			expect(panel).toHaveAttribute("data-motion", "instant");
			expect(panel.style.clipPath).toBe("");
			expect(gap.style.width).toBe("var(--ao-inspector-w, 500px)");
		} finally {
			frames.restore();
		}
	});

	it("turns a sweep around smoothly when toggled back mid-flight", () => {
		const frames = manualFrames();
		try {
			const { rerender, container } = render(toggling(false));
			const gap = container.querySelector<HTMLElement>('[data-slot="inspector-gap"]')!;
			sized(gap, screen.getByTestId("panel-inspector"));
			rerender(toggling(true));
			frames.flush(5);
			const turnAt = Number.parseFloat(gap.style.width);
			rerender(toggling(false));
			// It keeps opening for a moment as it slows, instead of jumping back.
			expect(Number.parseFloat(gap.style.width)).toBe(turnAt);
			frames.flush(1);
			expect(Number.parseFloat(gap.style.width)).toBeGreaterThan(turnAt);
			frames.flush(120);
			expect(gap.style.width).toBe("0px");
		} finally {
			frames.restore();
		}
	});

	it("settles an in-session close when its sweep lands", () => {
		const frames = manualFrames();
		try {
			const onClose = vi.fn();
			const { rerender, container } = render(toggling(true, onClose));
			sized(container.querySelector<HTMLElement>('[data-slot="inspector-gap"]')!, screen.getByTestId("panel-inspector"));
			rerender(toggling(false, onClose));
			frames.flush(3);
			// A child's transition is not the rail's sweep.
			const childEnd = new Event("transitionend", { bubbles: true });
			Object.defineProperty(childEnd, "propertyName", { value: "width" });
			fireEvent(screen.getByTestId("inspector-child"), childEnd);
			expect(onClose).not.toHaveBeenCalled();
			frames.flush(120);
			expect(onClose).toHaveBeenCalledTimes(1);
		} finally {
			frames.restore();
		}
	});

	it("settles an in-session close when no frames run (a hidden window)", () => {
		vi.useFakeTimers();
		const frames = manualFrames();
		try {
			const onClose = vi.fn();
			const { rerender, container } = render(toggling(true, onClose));
			sized(container.querySelector<HTMLElement>('[data-slot="inspector-gap"]')!, screen.getByTestId("panel-inspector"));
			rerender(toggling(false, onClose));
			expect(onClose).not.toHaveBeenCalled();
			act(() => vi.advanceTimersByTime(1_000));
			expect(onClose).toHaveBeenCalledTimes(1);
			expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-motion", "instant");
		} finally {
			frames.restore();
			vi.useRealTimers();
		}
	});

	it("shares a single gap and container between Quick Details and the full right sidebar", () => {
		const frames = manualFrames();
		try {
			const onClose = vi.fn();
			const renderShared = (isOpen: boolean, quickDetailsOpen: boolean, settledClosed: boolean) => (
				<SessionInspectorRail
					sessionKey="first"
					isOpen={isOpen}
					onCloseAnimationComplete={onClose}
					quickDetails={<div data-testid="qd-body">Quick details</div>}
					quickDetailsDocked={quickDetailsOpen}
					quickDetailsOpen={quickDetailsOpen}
					quickDetailsWidthPx={316}
					settledClosed={settledClosed}
					sizing={inspectorSizing("summary")}
					splitRef={splitRef}
				>
					<div>Inspector body</div>
				</SessionInspectorRail>
			);

			const { rerender, container } = render(renderShared(false, true, true));
			const gap = container.querySelector('[data-slot="inspector-gap"]') as HTMLElement;
			const panel = screen.getByTestId("panel-inspector");
			sized(gap, panel);
			// Quick Details floats: the gap (which also narrows the topbar) stays 0.
			expect(gap.style.width).toBe("0px");
			expect(panel.style.width).toBe("316px");
			expect(panel).toHaveAttribute("data-rail-mode", "quick-details");
			expect(panel).toHaveAttribute("data-rail-state", "expanded");
			expect(panel).not.toHaveAttribute("hidden");

			// Opening the right sidebar keeps the same container and springs its column open.
			rerender(renderShared(true, false, false));
			expect(panel).toHaveAttribute("data-rail-mode", "inspector");
			expect(panel).toHaveAttribute("data-rail-state", "expanded");
			expect(panel).toHaveAttribute("data-motion", "animated");
			frames.flush(4);
			const opening = Number.parseFloat(gap.style.width);
			expect(opening).toBeGreaterThan(0);
			expect(opening).toBeLessThan(500);
			frames.flush(120);
			expect(gap.style.width).toContain("var(--ao-inspector-w");
			expect(panel).toHaveAttribute("data-motion", "instant");

			// Back to Quick Details: the box stays the inspector's while its column
			// closes and the reveal narrows onto the card, then settles at the card's width.
			rerender(renderShared(false, true, false));
			expect(panel).toHaveAttribute("data-rail-mode", "quick-details");
			expect(panel.style.width).toContain("var(--ao-inspector-w");
			frames.flush(4);
			expect(panel.style.clipPath).toMatch(/^inset\(0 0 0 \d/);
			expect(onClose).not.toHaveBeenCalled();
			frames.flush(120);
			expect(gap.style.width).toBe("0px");
			expect(panel.style.width).toBe("316px");
			expect(panel.style.clipPath).toBe("");
			expect(onClose).toHaveBeenCalledTimes(1);

			// Closing Quick Details keeps its transparent chrome until the sweep lands.
			rerender(renderShared(false, false, true));
			expect(panel).toHaveAttribute("data-rail-state", "collapsed");
			expect(panel).toHaveAttribute("data-rail-mode", "quick-details");
			frames.flush(120);
			expect(panel).toHaveAttribute("data-rail-mode", "closed");
		} finally {
			frames.restore();
		}
	});
});
