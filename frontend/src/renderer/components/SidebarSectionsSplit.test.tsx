import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SIDEBAR_SECTION_MIN_PX, SidebarSectionsSplit } from "./SidebarSectionsSplit";
import { SIDEBAR_ORCHESTRATORS_HEIGHT_STORAGE_KEY, useSidebarViewStore } from "../stores/sidebar-view-store";

function renderSplit({ orchestrators = true } = {}) {
	const result = render(
		<div className="sidebar-sections-container" data-testid="container">
			<SidebarSectionsSplit
				orchestrators={orchestrators ? (
					<div data-orchestrators-section="" data-testid="orchestrators" />
				) : null}
			>
				<div>Sessions</div>
			</SidebarSectionsSplit>
		</div>,
	);
	vi.spyOn(screen.getByTestId("container"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 240, 700));
	if (orchestrators) {
		vi.spyOn(screen.getByTestId("orchestrators"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 240, 200));
	}
	return result;
}

const split = () => document.querySelector<HTMLElement>("[data-sidebar-sections-split]")!;
const MAX_HEIGHT_PX = 700 - 8 - SIDEBAR_SECTION_MIN_PX;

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
		expect(screen.getByRole("separator", { name: "Resize Orchestrators and Standalone sessions" })).toHaveAttribute("tabindex", "0");
	});

	it("has no divider when the Orchestrators section is not shown", () => {
		renderSplit({ orchestrators: false });
		expect(screen.queryByRole("separator")).toBeNull();
	});

	it("allows dragging past the last orchestrator while reserving space for Sessions", () => {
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
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(MAX_HEIGHT_PX);

		fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
		fireEvent.pointerMove(divider, { clientY: -2000, pointerId: 1 });
		fireEvent.pointerUp(divider, { pointerId: 1 });
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(SIDEBAR_SECTION_MIN_PX);
	});

	it("reserves a header and one row for Sessions when the sidebar is short", () => {
		renderSplit();
		vi.spyOn(screen.getByTestId("container"), "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 240, 300));
		const divider = screen.getByRole("separator");
		fireEvent.pointerDown(divider, { button: 0, clientY: 300, pointerId: 1 });
		fireEvent.pointerMove(divider, { clientY: 2000, pointerId: 1 });
		fireEvent.pointerUp(divider, { pointerId: 1 });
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
		expect(useSidebarViewStore.getState().orchestratorsHeight).toBe(MAX_HEIGHT_PX);
		expect(divider).toHaveAttribute("aria-valuenow", String(MAX_HEIGHT_PX));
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
