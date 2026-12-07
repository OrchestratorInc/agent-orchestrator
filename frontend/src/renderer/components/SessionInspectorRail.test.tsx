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

	// Dropped on the toggle, a saved width wider than the cap would jump the
	// panel out toward the chat for the first frames of the close.
	it("keeps the width cap through a close sweep, dropping it once the close lands", () => {
		const frames = manualFrames();
		try {
			const cap = "max-w-(--session-inspector-max-width)";
			const { rerender, container } = render(toggling(true));
			const gap = container.querySelector<HTMLElement>('[data-slot="inspector-gap"]')!;
			const panel = screen.getByTestId("panel-inspector");
			sized(gap, panel);
			expect(gap).toHaveClass(cap);
			expect(panel).toHaveClass(cap);
			rerender(toggling(false));
			frames.flush(3);
			expect(gap).toHaveClass(cap);
			expect(panel).toHaveClass(cap);
			frames.flush(120);
			expect(gap).not.toHaveClass(cap);
			expect(panel).not.toHaveClass(cap);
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

	it("renders Quick Details under the rail so the right sidebar sweeps open over it", () => {
		const frames = manualFrames();
		try {
			const onClose = vi.fn();
			const renderRail = (isOpen: boolean, settledClosed: boolean) => (
				<SessionInspectorRail
					sessionKey="first"
					isOpen={isOpen}
					onCloseAnimationComplete={onClose}
					quickDetails={<aside data-testid="qd-card">Quick details</aside>}
					settledClosed={settledClosed}
					sizing={inspectorSizing("summary")}
					splitRef={splitRef}
				>
					<div>Inspector body</div>
				</SessionInspectorRail>
			);

			// Quick Details alone: the card floats on its own, the rail stays closed
			// and takes no column, so nothing paints over the chat.
			const { rerender, container } = render(renderRail(false, true));
			const gap = container.querySelector('[data-slot="inspector-gap"]') as HTMLElement;
			const panel = screen.getByTestId("panel-inspector");
			const card = screen.getByTestId("qd-card");
			sized(gap, panel);
			expect(panel.contains(card)).toBe(false);
			// Earlier in the document than the rail, so the rail paints over it.
			expect(card.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
			expect(gap.style.width).toBe("0px");
			expect(panel).toHaveAttribute("hidden");
			expect(panel).toHaveAttribute("data-rail-mode", "closed");

			// Opening the right sidebar springs its column open and sweeps over the card.
			rerender(renderRail(true, false));
			expect(panel).not.toHaveAttribute("hidden");
			expect(panel).toHaveAttribute("data-rail-mode", "inspector");
			expect(panel).toHaveAttribute("data-motion", "animated");
			frames.flush(4);
			const opening = Number.parseFloat(gap.style.width);
			expect(opening).toBeGreaterThan(0);
			expect(opening).toBeLessThan(500);
			expect(panel.style.clipPath).toMatch(/^inset\(0 0 0 \d/);
			frames.flush(120);
			expect(gap.style.width).toContain("var(--ao-inspector-w");
			expect(panel.style.clipPath).toBe("");
			expect(panel).toHaveAttribute("data-motion", "instant");
			expect(screen.getByTestId("qd-card")).toBe(card);

			// Closing sweeps it away to reveal the card, then the rail settles hidden.
			rerender(renderRail(false, false));
			frames.flush(4);
			expect(panel.style.clipPath).toMatch(/^inset\(0 0 0 \d/);
			expect(onClose).not.toHaveBeenCalled();
			frames.flush(120);
			expect(gap.style.width).toBe("0px");
			expect(onClose).toHaveBeenCalledTimes(1);
			rerender(renderRail(false, true));
			expect(panel).toHaveAttribute("hidden");
		} finally {
			frames.restore();
		}
	});
	it("trades a docked Quick Details card's room for its column and clips the card at its edge", () => {
		const frames = manualFrames();
		// The card's room comes from a CSS variable on the content; jsdom does not
		// compute custom properties, so serve it here.
		const original = window.getComputedStyle.bind(window);
		const computed = vi.spyOn(window, "getComputedStyle").mockImplementation((element, pseudo) => {
			const style = original(element, pseudo);
			const read = style.getPropertyValue.bind(style);
			style.getPropertyValue = (name: string) => (name === "--quick-details-reserve" ? "300px" : read(name));
			return style;
		});
		// What the rail shows of the card: hidden right of its visible edge.
		const cardClip = (column: number) => {
			const hidden = 490 - (500 - column);
			return hidden > 0 ? `inset(0 ${hidden}px 0 0)` : "";
		};
		const split = createRef<HTMLDivElement>();
		try {
			const renderSplit = (isOpen: boolean) => (
				<div ref={split}>
					<div data-quick-details-docked="" data-slot="session-content" data-testid="session-content" />
					<SessionInspectorRail
						sessionKey="first"
						isOpen={isOpen}
						quickDetails={<aside data-slot="quick-details-card" data-testid="qd-card" />}
						settledClosed={false}
						sizing={inspectorSizing("summary")}
						splitRef={split}
					>
						<div>Inspector body</div>
					</SessionInspectorRail>
				</div>
			);
			const { rerender, container } = render(renderSplit(false));
			const gap = container.querySelector('[data-slot="inspector-gap"]') as HTMLElement;
			const panel = screen.getByTestId("panel-inspector");
			const card = screen.getByTestId("qd-card");
			const content = screen.getByTestId("session-content");
			sized(gap, panel);
			// The card ends 10px in from the rail's right edge (the panel spans 0-500).
			card.getBoundingClientRect = () => ({ width: 300, height: 0, x: 190, y: 0, top: 0, left: 190, right: 490, bottom: 0, toJSON: () => ({}) }) as DOMRect;

			rerender(renderSplit(true));
			// Before the sweep moves, the card's room is all still there.
			expect(content.style.paddingRight).toBe("300px");
			frames.flush(4);
			const column = Number.parseFloat(gap.style.width);
			expect(column).toBeGreaterThan(0);
			expect(column).toBeLessThan(500);
			// The chat's edge sits at whichever is wider: the column or the card's room.
			expect(content.style.paddingRight).toBe(`${Math.max(0, 300 - column)}px`);
			// The rail shows its rightmost `column` px; the card is hidden under them.
			expect(card.style.clipPath).toBe(cardClip(column));
			frames.flush(120);
			expect(content.style.paddingRight).toBe("");
			expect(card.style.clipPath).toBe("");

			rerender(renderSplit(false));
			frames.flush(4);
			const closing = Number.parseFloat(gap.style.width);
			expect(content.style.paddingRight).toBe(`${Math.max(0, 300 - closing)}px`);
			expect(card.style.clipPath).toBe(cardClip(closing));
			frames.flush(120);
			expect(content.style.paddingRight).toBe("");
			expect(card.style.clipPath).toBe("");

			// Quick Details turned off mid-sweep gives its room back at once.
			rerender(renderSplit(true));
			frames.flush(4);
			expect(content.style.paddingRight).not.toBe("");
			content.removeAttribute("data-quick-details-docked");
			frames.flush(1);
			expect(content.style.paddingRight).toBe("");
			frames.flush(120);
		} finally {
			computed.mockRestore();
			frames.restore();
		}
	});
});
