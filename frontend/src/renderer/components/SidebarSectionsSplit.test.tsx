import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIDEBAR_SECTION_MIN_PX, SidebarSectionsSplit } from "./SidebarSectionsSplit";
import { SIDEBAR_ORCHESTRATORS_HEIGHT_STORAGE_KEY, useSidebarViewStore } from "../stores/sidebar-view-store";

/**
 * Lays the sidebar out as jsdom cannot: the Orchestrators section shows 200px
 * from y=100 of a sidebar ending at y=800, and its rows run 240px past that.
 */
function renderSplit({ orchestrators = true } = {}) {
	const result = render(
		<div className="sidebar-sections-container" data-testid="container">
			<SidebarSectionsSplit
				orchestrators={orchestrators ? (
					<div data-orchestrators-section="" data-testid="orchestrators">
						<div data-sidebar-section-scroller="" data-testid="scroller" />
					</div>
				) : null}
			>
				<div>Sessions</div>
			</SidebarSectionsSplit>
		</div>,
	);
	vi.spyOn(screen.getByTestId("container"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 240, 800));
	if (orchestrators) {
		vi.spyOn(screen.getByTestId("orchestrators"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 240, 200));
		const scroller = screen.getByTestId("scroller");
		Object.defineProperty(scroller, "scrollHeight", { configurable: true, value: 400 });
		Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 160 });
	}
	return result;
}

const split = () => document.querySelector<HTMLElement>("[data-sidebar-sections-split]")!;
// Every row showing: 200px shown + 240px scrolled out of view.
const NATURAL_PX = 440;

beforeEach(() => {
	window.localStorage.clear();
	useSidebarViewStore.setState({ orchestratorsHeight: null });
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("SidebarSectionsSplit", () => {
	it("leaves the sections to the grid until the divider is moved", () => {
		renderSplit();
		expect(split()).not.toHaveAttribute("data-split");
		expect(split().style.getPropertyValue("--sidebar-orchestrators-height")).toBe("");
		expect(screen.getByRole("separator", { name: "Resize Orchestrators and Sessions" })).toHaveAttribute("tabindex", "0");
	});

	it("has no divider when the Orchestrators section is not shown", () => {
		renderSplit({ orchestrators: false });
		expect(screen.queryByRole("separator")).toBeNull();
	});

	it("drags the Orchestrators height, clamped between one row and every row, and saves it", () => {
		renderSplit();
		const divider = screen.getByRole("separator");
		fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
		expect(document.body.classList.contains("is-resizing-x")).toBe(true);
		fireEvent.pointerMove(divider, { clientY: 350, pointerId: 1 });
		fireEvent.pointerUp(divider, { clientY: 350, pointerId: 1 });
		expect(document.body.classList.contains("is-resizing-x")).toBe(false);
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(250);
		expect(window.localStorage.getItem(SIDEBAR_ORCHESTRATORS_HEIGHT_STORAGE_KEY)).toBe("250");
		expect(split()).toHaveAttribute("data-split", "custom");
		expect(split().style.getPropertyValue("--sidebar-orchestrators-height")).toBe("250px");

		fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
		fireEvent.pointerMove(divider, { clientY: 2000, pointerId: 1 });
		fireEvent.pointerUp(divider, { pointerId: 1 });
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(NATURAL_PX);

		fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
		fireEvent.pointerMove(divider, { clientY: -2000, pointerId: 1 });
		fireEvent.pointerUp(divider, { pointerId: 1 });
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(SIDEBAR_SECTION_MIN_PX);
	});

	it("keeps Sessions its minimum when the sidebar is short", () => {
		renderSplit();
		vi.spyOn(screen.getByTestId("container"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 240, 400));
		const divider = screen.getByRole("separator");
		fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
		fireEvent.pointerMove(divider, { clientY: 2000, pointerId: 1 });
		fireEvent.pointerUp(divider, { pointerId: 1 });
		// 400 bottom − 100 top − 8 gap − 72 for Sessions.
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(220);
	});

	it("changes nothing on a click without a move", () => {
		renderSplit();
		const divider = screen.getByRole("separator");
		fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
		fireEvent.pointerUp(divider, { clientY: 300, pointerId: 1 });
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBeNull();
		expect(split()).not.toHaveAttribute("data-split");
	});

	it("moves with the arrow keys, Home and End", () => {
		renderSplit();
		const divider = screen.getByRole("separator");
		divider.focus();
		fireEvent.keyDown(divider, { key: "ArrowUp" });
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(176);
		fireEvent.keyDown(divider, { key: "ArrowDown" });
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(224);
		fireEvent.keyDown(divider, { key: "End" });
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(NATURAL_PX);
		expect(divider).toHaveAttribute("aria-valuenow", String(NATURAL_PX));
		fireEvent.keyDown(divider, { key: "Home" });
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(SIDEBAR_SECTION_MIN_PX);
	});

	it("goes back to the shared layout on a double-click", () => {
		useSidebarViewStore.setState({ orchestratorsHeight: 180 });
		renderSplit();
		expect(split()).toHaveAttribute("data-split", "custom");
		fireEvent.doubleClick(screen.getByRole("separator"));
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBeNull();
		expect(window.localStorage.getItem(SIDEBAR_ORCHESTRATORS_HEIGHT_STORAGE_KEY)).toBe("null");
		expect(split()).not.toHaveAttribute("data-split");
	});
});
