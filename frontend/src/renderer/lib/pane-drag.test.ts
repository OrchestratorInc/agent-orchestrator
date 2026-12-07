import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { beginPaneTabDrag, isPaneTabDragging, registerPaneDropTarget } from "./pane-drag";

describe("pane tab drag completion", () => {
	let source: HTMLButtonElement;
	let unregister: () => void;
	const select = vi.fn();
	const commit = vi.fn();
	const resolve = vi.fn((_key: string, _x: number, _y: number) => ({
		rect: { left: 0, top: 40, width: 400, height: 300 },
		commit,
	}));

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
		expect(document.body.querySelector(".pane-drag-ghost")).toBeNull();
		expect(document.body.querySelector(".pane-drop-preview")).toBeNull();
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

	it("sizes the ghost to the tab frame, not the wrapper that was pressed", () => {
		const frame = document.createElement("span");
		frame.setAttribute("data-terminal-tab-frame", "");
		source.appendChild(frame);
		vi.spyOn(frame, "getBoundingClientRect").mockReturnValue(new DOMRect(4, 2, 96, 34));
		holdTab();

		const ghost = document.body.querySelector<HTMLElement>(".pane-drag-ghost");
		expect(ghost?.style.width).toBe("96px");
		expect(ghost?.style.height).toBe("34px");
		expect(ghost?.firstElementChild?.hasAttribute("data-terminal-tab-frame")).toBe(true);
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
		const dock = vi.fn((_key: string, x: number) => (x > 500 ? { rect: { left: 500, top: 0, width: 2, height: 30 }, commit: dockCommit } : null));
		const deaf = vi.fn(() => ({ rect: { left: 0, top: 0, width: 1, height: 1 }, commit: vi.fn() }));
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

	it("draws no box for a strip insert, lets the strip make room once per spot, and gives the room back", () => {
		const hide = vi.fn();
		const show = vi.fn((_ghost: { width: number; height: number }) => hide);
		const insertCommit = vi.fn();
		const removeInsert = registerPaneDropTarget({
			canDrag: () => true,
			priority: 10,
			resolve: (_key, x) => (x > 500 ? { rect: { left: 520, top: 4, width: 0, height: 24 }, kind: "insert", id: x > 700 ? "b" : "a", show, commit: insertCommit } : null),
		});
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
		holdTab();
		const move = (x: number, y: number) => {
			window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: x, clientY: y }));
			vi.advanceTimersByTime(1);
		};
		move(600, 10);
		move(620, 10);
		const preview = document.body.querySelector<HTMLElement>(".pane-drop-preview")!;
		expect(preview.hasAttribute("data-visible")).toBe(false);
		expect(show).toHaveBeenCalledTimes(1);
		// Another spot in the strip: the first gap closes and the next opens.
		move(800, 10);
		expect(hide).toHaveBeenCalledTimes(1);
		expect(show).toHaveBeenCalledTimes(2);
		// Over a pane the room is given back and the box shows.
		move(300, 200);
		expect(hide).toHaveBeenCalledTimes(2);
		expect(preview.hasAttribute("data-visible")).toBe(true);
		move(600, 10);
		window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 600, clientY: 10 }));
		expect(document.body.querySelector(".pane-drag-ghost")?.hasAttribute("data-landing")).toBe(true);
		expect(hide).toHaveBeenCalledTimes(3);
		vi.runAllTimers();
		expect(insertCommit).toHaveBeenCalledTimes(1);
		removeInsert();
		vi.unstubAllGlobals();
	});

	it("keeps easing while a canceled drag closes the room it opened, and not after a drop", () => {
		const removeInsert = registerPaneDropTarget({
			canDrag: () => true,
			priority: 10,
			resolve: (_key, x) => (x > 500 ? { rect: { left: 520, top: 4, width: 0, height: 24 }, kind: "insert", id: "a", show: () => () => {}, commit: vi.fn() } : null),
		});
		vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0));
		const hover = () => {
			holdTab();
			window.dispatchEvent(new PointerEvent("pointermove", { pointerId: 1, clientX: 600, clientY: 10 }));
			vi.advanceTimersByTime(1);
		};
		hover();
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		expect(document.body.classList.contains("is-pane-dragging")).toBe(false);
		expect(document.body.classList.contains("is-pane-drag-settling")).toBe(true);
		vi.runAllTimers();
		expect(document.body.classList.contains("is-pane-drag-settling")).toBe(false);
		hover();
		window.dispatchEvent(new PointerEvent("pointerup", { pointerId: 1, clientX: 600, clientY: 10 }));
		expect(document.body.classList.contains("is-pane-drag-settling")).toBe(false);
		vi.runAllTimers();
		removeInsert();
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
