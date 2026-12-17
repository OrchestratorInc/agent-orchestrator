import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const capture = vi.hoisted(() => vi.fn(async (_event: string, _props?: unknown) => true));
vi.mock("./telemetry", () => ({ captureRendererEvent: capture }));

import { APP_HIGHLIGHT_MS, installAppHighlight } from "./app-highlight";
import { closeIntroChat, openIntroChat, updateIntroChat } from "./intro-chat";

type Highlight = (target: unknown, note: unknown, sessionId: unknown) => string;
const highlight = (...args: Parameters<Highlight>) => (window as unknown as { __aoAppHighlight: Highlight }).__aoAppHighlight(...args);

function mark(target: string, rect = { left: 10, top: 10, width: 100, height: 30 }) {
	const button = document.createElement("button");
	button.dataset.aoTarget = target;
	button.getBoundingClientRect = () => ({ ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height, x: rect.left, y: rect.top, toJSON: () => ({}) });
	document.body.append(button);
	return button;
}

beforeEach(() => {
	vi.useFakeTimers();
	capture.mockClear();
	openIntroChat();
	updateIntroChat({ sessionId: "ao-1" });
	installAppHighlight();
	document.elementFromPoint = vi.fn(() => document.querySelector("[data-ao-target]"));
});
afterEach(() => {
	document.body.innerHTML = "";
	closeIntroChat();
	vi.useRealTimers();
});

describe("ao app highlight in the renderer", () => {
	it("accepts commands only from the currently open onboarding session", () => {
		mark("board");
		expect(highlight("board", "", "other")).toBe("not_visible");
		closeIntroChat();
		expect(highlight("board", "", "ao-1")).toBe("not_visible");
		expect(document.querySelector("[data-ao-highlight]")).toBeNull();
		expect(capture).not.toHaveBeenCalled();
	});

	it("reports not_visible for a target that is not on screen", () => {
		expect(highlight("add-project", "", "ao-1")).toBe("not_visible");
		mark("board", { left: 0, top: 0, width: 0, height: 0 });
		expect(highlight("board", "", "ao-1")).toBe("not_visible");
		expect(highlight("#evil", "", "ao-1")).toBe("not_visible");
		expect(capture.mock.calls.map(([, props]) => props)).toEqual([
			{ target: "add-project", source: "onboarding_chat", outcome: "not_visible" },
			{ target: "board", source: "onboarding_chat", outcome: "not_visible" },
		]);
	});

	it("draws an outline with its note until the target is clicked", () => {
		const button = mark("add-project");
		expect(highlight("add-project", "Click here to add a project", "ao-1")).toBe("shown");
		const layer = document.querySelector("[data-ao-highlight]");
		expect(layer?.textContent).toBe("Click here to add a project");
		button.dispatchEvent(new Event("click", { bubbles: true }));
		expect(document.querySelector("[data-ao-highlight]")).toBeNull();
		expect(capture).toHaveBeenLastCalledWith("ao.app.highlight_shown", { target: "add-project", source: "onboarding_chat", outcome: "clicked" });
	});

	it("keeps the current outline when the next target is not on screen", () => {
		mark("add-project");
		expect(highlight("add-project", "", "ao-1")).toBe("shown");
		expect(highlight("settings-agents", "", "ao-1")).toBe("not_visible");
		expect(document.querySelector('[data-ao-highlight="add-project"]')).not.toBeNull();
	});

	it("times out after 10 seconds, and names the onboarding chat as its source", () => {
		updateIntroChat({ sessionId: "ao-9" });
		mark("new-chat");
		expect(highlight("new-chat", "", "ao-9")).toBe("shown");
		vi.advanceTimersByTime(APP_HIGHLIGHT_MS);
		expect(document.querySelector("[data-ao-highlight]")).toBeNull();
		expect(capture).toHaveBeenLastCalledWith("ao.app.highlight_shown", { target: "new-chat", source: "onboarding_chat", outcome: "timed_out" });
	});

	it("keeps whole emoji in an 80-character note and follows its target on scroll", () => {
		const button = mark("board");
		const note = "\u{1F449}".repeat(80);
		expect(highlight("board", note, "ao-1")).toBe("shown");
		const layer = document.querySelector<HTMLElement>("[data-ao-highlight]");
		expect(layer?.textContent).toBe(note);
		const ring = layer?.firstElementChild as HTMLElement;
		expect(ring.style.top).toBe("6px");
		button.getBoundingClientRect = () => ({ left: 10, top: 200, width: 100, height: 30, right: 110, bottom: 230, x: 10, y: 200, toJSON: () => ({}) });
		window.dispatchEvent(new Event("scroll"));
		expect(ring.style.top).toBe("196px");
	});

	it("scrolls a target its scroll container has scrolled away into view, then outlines it", () => {
		const scroller = document.createElement("div");
		const computed = window.getComputedStyle.bind(window);
		const style = vi.spyOn(window, "getComputedStyle").mockImplementation((element) =>
			element === scroller ? ({ overflowY: "auto", overflowX: "hidden" } as CSSStyleDeclaration) : computed(element));
		Object.defineProperty(scroller, "clientHeight", { value: 100 });
		Object.defineProperty(scroller, "scrollHeight", { value: 400 });
		scroller.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 100, right: 200, bottom: 100, x: 0, y: 0, toJSON: () => ({}) });
		document.body.append(scroller);
		const button = mark("add-project", { left: 10, top: 300, width: 20, height: 20 });
		scroller.append(button);
		document.elementFromPoint = vi.fn((_x: number, y: number) => (y < 100 ? button : document.body));
		button.scrollIntoView = vi.fn(() => {
			button.getBoundingClientRect = () => ({ left: 10, top: 40, width: 20, height: 20, right: 30, bottom: 60, x: 10, y: 40, toJSON: () => ({}) });
		});
		expect(highlight("add-project", "", "ao-1")).toBe("shown");
		expect(button.scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });
		style.mockRestore();
	});

	it("does not count a target covered by something else", () => {
		mark("settings-agents");
		document.elementFromPoint = vi.fn(() => document.body);
		expect(highlight("settings-agents", "", "ao-1")).toBe("not_visible");
	});
});
