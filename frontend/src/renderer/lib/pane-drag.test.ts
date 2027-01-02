import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginPaneTabDrag, isPaneTabDragging, registerPaneDropTarget } from "./pane-drag";

describe("pane tab drag completion", () => {
	let source: HTMLButtonElement;
	let unregister: () => void;
	const select = vi.fn();
	const commit = vi.fn();
	const line = () => ({ target: document.body, edge: "after" as const, axis: "x" as const });
	const resolve = vi.fn((_key: string, _x: number, _y: number) => ({ line: line(), commit }));

	beforeEach(() => {
		vi.useFakeTimers();
		select.mockClear();
		commit.mockClear();
		resolve.mockClear();
		source = document.createElement("button");
		source.textContent = "Terminal";
		source.addEventListener("click", select);
		document.body.appendChild(source);
		vi.spyOn(source, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 120, 40));
		unregister = registerPaneDropTarget({ canDrag: () => true, resolve });
	});

	afterEach(() => {
		window.dispatchEvent(new Event("blur"));
		vi.runAllTimers();
		unregister();
		source.remove();
		vi.restoreAllMocks();
		vi.useRealTimers();
	});

	function holdTab() {
		beginPaneTabDrag({ pointerId: 1, clientX: 20, clientY: 20, button: 0, target: source }, "terminal", source);
		vi.advanceTimersByTime(320);
		expect(isPaneTabDragging()).toBe(true);
	}

	it.each(["Escape", "blur", "pointercancel"])("does not select a held tab when canceled with %s", (reason) => {
		holdTab();
		if (reason === "Escape") window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		else if (reason === "blur") window.dispatchEvent(new Event("blur"));
		else window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1 }));
		vi.runAllTimers();

		expect(isPaneTabDragging()).toBe(false);
		expect(select).not.toHaveBeenCalled();
		expect(commit).not.toHaveBeenCalled();
		expect(document.body.querySelector(".drop-line")).toBeNull();
		expect(document.documentElement.dataset.rowDrag).toBeUndefined();
		expect(source.hasAttribute("data-pane-drag-source")).toBe(false);
	});

	it("selects a held tab once when released in place", () => {
		holdTab();
		window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 20, clientY: 20 }));
		// The browser's captured click is swallowed before the intended one is replayed.
		source.click();
		vi.runAllTimers();

		expect(select).toHaveBeenCalledTimes(1);
		expect(commit).not.toHaveBeenCalled();
	});

	it.each(["tablist", "data-tab-strip"])("uses the %s strip bounds rather than the individual tab", (kind) => {
		const strip = document.createElement("div");
		if (kind === "tablist") strip.setAttribute("role", "tablist");
		else strip.setAttribute("data-tab-strip", "");
		document.body.appendChild(strip);
		strip.appendChild(source);
		const bounds = vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 40));
		beginPaneTabDrag({ pointerId: 1, clientX: 20, clientY: 20, button: 0, target: source }, "terminal", source);
		expect(bounds).toHaveBeenCalledOnce();
		strip.remove();
	});

	it("drops at the release coordinates even without another pointer move", () => {
		holdTab();
		window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 300, clientY: 200 }));
		vi.runAllTimers();

		expect(resolve).toHaveBeenLastCalledWith("terminal", 300, 200);
		expect(commit).toHaveBeenCalledTimes(1);
		expect(select).not.toHaveBeenCalled();
	});

	it("asks several targets by priority and skips one that cannot take the tab", () => {
		const dockCommit = vi.fn();
		const dock = vi.fn((_key: string, x: number) => (x > 500 ? { line: line(), commit: dockCommit } : null));
		const deaf = vi.fn(() => ({ line: line(), commit: vi.fn() }));
		const removeDock = registerPaneDropTarget({ canDrag: () => true, resolve: dock, priority: 10 });
		const removeDeaf = registerPaneDropTarget({ canDrag: () => false, resolve: deaf, priority: 20 });
		holdTab();
		// Past the dock's edge the higher-priority dock takes the drop.
		window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 600, clientY: 10 }));
		vi.runAllTimers();
		expect(dockCommit).toHaveBeenCalledTimes(1);
		expect(commit).not.toHaveBeenCalled();
		expect(deaf).not.toHaveBeenCalled();
		// Where the dock has nothing to say, the next target answers.
		holdTab();
		window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 300, clientY: 200 }));
		vi.runAllTimers();
		expect(commit).toHaveBeenCalledTimes(1);
		removeDock();
		removeDeaf();
	});

	it("leaves the tab in place and shows the drop line and cursor where it would land, until the drop", () => {
		const target = document.body.appendChild(document.createElement("div"));
		const lineCommit = vi.fn();
		const removeLine = registerPaneDropTarget({
			canDrag: () => true,
			priority: 10,
			resolve: (_key, x) => (x > 500 ? { line: { target, edge: "before", axis: "x" }, commit: lineCommit } : null),
		});
		unregister();
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
		vi.stubGlobal("cancelAnimationFrame", (handle: number) => window.clearTimeout(handle));
		holdTab();
		const move = (x: number, y: number) => {
			window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: x, clientY: y }));
			vi.advanceTimersByTime(1);
		};
		expect(source.hasAttribute("data-pane-drag-source")).toBe(true);
		expect(document.body.querySelector(".pane-drag-ghost")).toBeNull();
		move(600, 10);
		expect(document.body.querySelector(".drop-line")).not.toBeNull();
		expect(document.documentElement.dataset.rowDrag).toBe("grabbing");
		// Where nothing takes the tab: no line, and the cursor says so.
		move(300, 200);
		expect(document.body.querySelector(".drop-line")).toBeNull();
		expect(document.documentElement.dataset.rowDrag).toBe("none");
		move(600, 10);
		window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 600, clientY: 10 }));
		expect(document.body.querySelector(".drop-line")).toBeNull();
		expect(document.documentElement.dataset.rowDrag).toBeUndefined();
		expect(source.hasAttribute("data-pane-drag-source")).toBe(false);
		vi.runAllTimers();
		expect(lineCommit).toHaveBeenCalledTimes(1);
		removeLine();
		target.remove();
		unregister = registerPaneDropTarget({ canDrag: () => true, resolve });
		vi.unstubAllGlobals();
	});

	it("lifts a tab pulled out of the strip's end only when a target takes tabs sideways", () => {
		const strip = document.createElement("div");
		strip.setAttribute("role", "tablist");
		document.body.appendChild(strip);
		strip.appendChild(source);
		vi.spyOn(strip, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 400, 40));
		const press = () => beginPaneTabDrag({ pointerId: 1, clientX: 20, clientY: 20, button: 0, target: source }, "terminal", source);
		press();
		window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 430, clientY: 20 }));
		expect(isPaneTabDragging()).toBe(false);
		window.dispatchEvent(new PointerEvent("pointercancel", { pointerId: 1 }));
		const removeSideways = registerPaneDropTarget({ canDrag: () => true, resolve: () => null, sideways: true });
		press();
		window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 430, clientY: 20 }));
		expect(isPaneTabDragging()).toBe(true);
		removeSideways();
		strip.remove();
	});
});
