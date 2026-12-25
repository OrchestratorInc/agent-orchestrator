import { render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useTabListTabStop } from "./useTabListTabStop";

function Tabs({ active, count = 3 }: { active: number | null; count?: number }) {
	const ref = useTabListTabStop<HTMLDivElement>();
	return (
		<div ref={ref} role="tablist">
			{Array.from({ length: count }, (_, i) => (
				<button key={i} role="tab" aria-selected={active === i} tabIndex={active === i ? 0 : -1}>
					tab {i}
				</button>
			))}
		</div>
	);
}

function OwnedTabs({ keys }: { keys: string[] }) {
	const ref = useTabListTabStop<HTMLDivElement>();
	return (
		<div ref={ref} data-tab-strip="">
			<div data-tablist-owner="" role="tablist" />
			{keys.map((key) => <button key={key} role="tab">{key}</button>)}
			<button>Menu</button>
		</div>
	);
}

const tabStops = (container: HTMLElement) => Array.from(container.querySelectorAll<HTMLElement>('[role="tab"]')).filter((tab) => tab.tabIndex === 0);

describe("useTabListTabStop", () => {
	afterEach(() => vi.restoreAllMocks());

	it("owns only tabs and keeps their ids unique after removal, addition and reorder", () => {
		const { container, rerender } = render(<OwnedTabs keys={["a", "b"]} />);
		const owner = container.querySelector('[role="tablist"]')!;
		const owned = () => owner.getAttribute("aria-owns")!.split(" ").map((id) => document.getElementById(id));
		const firstTabs = Array.from(container.querySelectorAll('[role="tab"]'));
		expect(owned()).toEqual(firstTabs);
		expect(owner.querySelector("button")).toBeNull();
		rerender(<OwnedTabs keys={["b", "c"]} />);
		const nextTabs = Array.from(container.querySelectorAll('[role="tab"]'));
		expect(owned()).toEqual(nextTabs);
		expect(nextTabs[0].id).toBe(firstTabs[1].id);
		expect(nextTabs[1].id).not.toBe(nextTabs[0].id);
		rerender(<OwnedTabs keys={["c", "b"]} />);
		expect(owned()).toEqual([nextTabs[1], nextTabs[0]]);
	});

	it("updates ownership for child-only role changes, such as inline rename", async () => {
		const { container } = render(<OwnedTabs keys={["a", "b"]} />);
		const owner = container.querySelector('[role="tablist"]')!;
		const tabs = container.querySelectorAll('[role="tab"]');
		tabs[0].removeAttribute("role");
		await waitFor(() => expect(owner).toHaveAttribute("aria-owns", tabs[1].id));
		tabs[0].setAttribute("role", "tab");
		await waitFor(() => expect(owner).toHaveAttribute("aria-owns", `${tabs[0].id} ${tabs[1].id}`));
	});

	it("keeps one ownership observer across renders of the same list", () => {
		const observe = vi.spyOn(MutationObserver.prototype, "observe");
		const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
		const { rerender, unmount } = render(<OwnedTabs keys={["a", "b"]} />);
		rerender(<OwnedTabs keys={["a", "b", "c"]} />);
		rerender(<OwnedTabs keys={["c"]} />);
		expect(observe).toHaveBeenCalledTimes(1);
		expect(disconnect).not.toHaveBeenCalled();
		unmount();
		expect(disconnect).toHaveBeenCalledTimes(1);
	});

	it("makes the first tab tabbable when none is active", () => {
		const { container } = render(<Tabs active={null} />);
		const stops = tabStops(container);
		expect(stops).toHaveLength(1);
		expect(stops[0]).toHaveTextContent("tab 0");
	});

	it("leaves the active tab as the only tab stop", () => {
		const { container } = render(<Tabs active={1} />);
		expect(tabStops(container).map((tab) => tab.textContent)).toEqual(["tab 1"]);
	});

	it("does not leave a second tab stop behind after the active tab appears", () => {
		const { container, rerender } = render(<Tabs active={null} />);
		expect(tabStops(container)).toHaveLength(1);
		rerender(<Tabs active={2} />);
		expect(tabStops(container).map((tab) => tab.textContent)).toEqual(["tab 2"]);
		rerender(<Tabs active={null} />);
		expect(tabStops(container).map((tab) => tab.textContent)).toEqual(["tab 0"]);
	});

	it("does nothing for an empty list", () => {
		const { container } = render(<Tabs active={null} count={0} />);
		expect(tabStops(container)).toHaveLength(0);
	});

	it("scrolls the selected tab into view only when the selection changes", () => {
		const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
		// The scroll runs in the next frame so it shares that frame's layout.
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
			callback(0);
			return 0;
		});
		const { rerender } = render(<Tabs active={0} />);
		expect(scroll).toHaveBeenCalledTimes(1);
		rerender(<Tabs active={0} />);
		expect(scroll).toHaveBeenCalledTimes(1);
		rerender(<Tabs active={2} />);
		expect(scroll).toHaveBeenCalledTimes(2);
		expect(scroll.mock.contexts[1]).toHaveTextContent("tab 2");
	});

	it("scrolls once for a burst of selection changes within a frame", () => {
		const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
		const frames: FrameRequestCallback[] = [];
		vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => frames.push(callback));
		vi.spyOn(window, "cancelAnimationFrame").mockImplementation((id) => {
			frames[id - 1] = () => undefined;
		});
		const { rerender } = render(<Tabs active={0} />);
		rerender(<Tabs active={1} />);
		rerender(<Tabs active={2} />);
		expect(scroll).not.toHaveBeenCalled();
		for (const frame of frames) frame(0);
		expect(scroll).toHaveBeenCalledTimes(1);
		expect(scroll.mock.contexts[0]).toHaveTextContent("tab 2");
	});

	it("does not scroll when no tab is selected", () => {
		const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
		render(<Tabs active={null} />);
		expect(scroll).not.toHaveBeenCalled();
	});
});
