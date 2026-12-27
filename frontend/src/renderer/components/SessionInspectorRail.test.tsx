import { render, screen } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it, vi } from "vitest";
import { SessionInspectorRail, inspectorSizing } from "./SessionInspectorRail";

describe("SessionInspectorRail", () => {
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
			rerender(rail("second", to));
			expect(screen.getByTestId("panel-inspector")).toHaveAttribute("data-motion", "instant");
		},
	);

	it("toggles open and closed instantly within the current session and across navigation", () => {
		const { rerender, container } = render(rail("first", false));
		const gap = container.querySelector<HTMLElement>('[data-slot="inspector-gap"]')!;
		const panel = screen.getByTestId("panel-inspector");
		expect(gap.style.width).toBe("0px");
		expect(panel).toHaveAttribute("data-motion", "instant");

		rerender(rail("first", true));
		expect(panel).toHaveAttribute("data-motion", "instant");
		expect(gap).toHaveAttribute("data-motion", "instant");
		expect(gap.style.width).toBe("var(--ao-inspector-w, 500px)");
		expect(panel.style.clipPath).toBe("");
		expect(panel.style.transform).toBe("");

		rerender(rail("first", false));
		expect(panel).toHaveAttribute("data-motion", "instant");
		expect(gap.style.width).toBe("0px");

		rerender(rail("second", true));
		expect(panel).toHaveAttribute("data-motion", "instant");
		expect(gap.style.width).toBe("var(--ao-inspector-w, 500px)");
	});

	it("settles a close before paint for both navigation and in-session toggles", () => {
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
		rerender(closing("first", false));
		expect(onClose).toHaveBeenCalledTimes(1);

		rerender(closing("second", true));
		rerender(closing("third", false));
		expect(onClose).toHaveBeenCalledTimes(2);
	});

	it("applies the width cap while open and drops it immediately when closed", () => {
		const cap = "max-w-(--session-inspector-max-width)";
		const { rerender, container } = render(rail("first", true));
		const gap = container.querySelector<HTMLElement>('[data-slot="inspector-gap"]')!;
		const panel = screen.getByTestId("panel-inspector");
		expect(gap).toHaveClass(cap);
		expect(panel).toHaveClass(cap);

		rerender(rail("first", false));
		expect(gap).not.toHaveClass(cap);
		expect(panel).not.toHaveClass(cap);
	});

	it("renders Quick Details under the rail and switches open/closed immediately", () => {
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

		const { rerender, container } = render(renderRail(false, true));
		const gap = container.querySelector('[data-slot="inspector-gap"]') as HTMLElement;
		const panel = screen.getByTestId("panel-inspector");
		const card = screen.getByTestId("qd-card");
		expect(panel.contains(card)).toBe(false);
		expect(card.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(gap.style.width).toBe("0px");
		expect(panel).toHaveAttribute("hidden");
		expect(panel).toHaveAttribute("data-rail-mode", "closed");

		rerender(renderRail(true, false));
		expect(panel).not.toHaveAttribute("hidden");
		expect(panel).toHaveAttribute("data-rail-mode", "inspector");
		expect(panel).toHaveAttribute("data-motion", "instant");
		expect(gap.style.width).toContain("var(--ao-inspector-w");
		expect(screen.getByTestId("qd-card")).toBe(card);

		rerender(renderRail(false, false));
		expect(gap.style.width).toBe("0px");
		expect(onClose).toHaveBeenCalledTimes(1);
		rerender(renderRail(false, true));
		expect(panel).toHaveAttribute("hidden");
	});
});
