import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearNavRowPending, markNavRowPending, settleNavRowPending } from "./optimistic-nav-row";

function sidebarWithRows() {
	document.body.innerHTML = `
		<div data-slot="sidebar">
			<div data-session-row id="first"></div>
			<div data-session-row id="second"></div>
		</div>
		<div data-session-row id="outside"></div>`;
	const byId = (id: string) => document.getElementById(id)!;
	return { sidebar: document.querySelector<HTMLElement>('[data-slot="sidebar"]')!, first: byId("first"), second: byId("second"), outside: byId("outside") };
}

describe("optimistic nav row", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	afterEach(() => {
		clearNavRowPending();
		vi.useRealTimers();
		document.body.innerHTML = "";
	});

	it("marks the clicked row and its sidebar", () => {
		const { sidebar, first, second } = sidebarWithRows();
		markNavRowPending(first);
		expect(first.hasAttribute("data-nav-pending")).toBe(true);
		expect(sidebar.hasAttribute("data-nav-pending")).toBe(true);
		expect(second.hasAttribute("data-nav-pending")).toBe(false);
	});

	it("moves the mark to the row clicked last", () => {
		const { sidebar, first, second } = sidebarWithRows();
		markNavRowPending(first);
		markNavRowPending(second);
		expect(first.hasAttribute("data-nav-pending")).toBe(false);
		expect(second.hasAttribute("data-nav-pending")).toBe(true);
		expect(sidebar.hasAttribute("data-nav-pending")).toBe(true);
	});

	it("ignores a row outside a sidebar", () => {
		const { outside } = sidebarWithRows();
		markNavRowPending(outside);
		markNavRowPending(null);
		expect(document.querySelectorAll("[data-nav-pending]")).toHaveLength(0);
	});

	it("drops the mark by itself when the row never becomes active", () => {
		const { sidebar, first } = sidebarWithRows();
		markNavRowPending(first);
		vi.advanceTimersByTime(2999);
		expect(first.hasAttribute("data-nav-pending")).toBe(true);
		vi.advanceTimersByTime(1);
		expect(first.hasAttribute("data-nav-pending")).toBe(false);
		expect(sidebar.hasAttribute("data-nav-pending")).toBe(false);
	});

	it("holds the mark briefly once the row is active, then drops it", () => {
		const { sidebar, first } = sidebarWithRows();
		markNavRowPending(first);
		settleNavRowPending(first);
		vi.advanceTimersByTime(299);
		expect(first.hasAttribute("data-nav-pending")).toBe(true);
		vi.advanceTimersByTime(1);
		expect(first.hasAttribute("data-nav-pending")).toBe(false);
		expect(sidebar.hasAttribute("data-nav-pending")).toBe(false);
	});

	it("leaves another row's mark alone when an unmarked row settles", () => {
		const { first, second } = sidebarWithRows();
		markNavRowPending(first);
		settleNavRowPending(second);
		settleNavRowPending(null);
		vi.advanceTimersByTime(300);
		expect(first.hasAttribute("data-nav-pending")).toBe(true);
	});
});
