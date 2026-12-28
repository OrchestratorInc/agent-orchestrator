import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { heldByEscapeSurface, SAME_ESCAPE_MS, useArtifactFrameEscape } from "./artifact-escape";
import { aoBridge } from "./bridge";

let escape: (() => void) | undefined;

function Surface({ active, container, onEscape }: { active: boolean; container: () => Element | null; onEscape: () => void }) {
	useArtifactFrameEscape(active, container, onEscape);
	return null;
}

/**
 * Focus in a cross-origin framed page: Chromium leaves the frame as this
 * document's activeElement and sends it no focusin.
 */
function focusFrameIn(parent: Element, tag: "iframe" | "webview" = "iframe") {
	const frame = document.createElement(tag);
	parent.append(frame);
	Object.defineProperty(document, "activeElement", { configurable: true, get: () => frame });
	return frame;
}

describe("useArtifactFrameEscape", () => {
	beforeEach(() => {
		vi.spyOn(aoBridge.artifactEscape, "onEscape").mockImplementation((listener) => {
			escape = listener;
			return () => { if (escape === listener) escape = undefined; };
		});
	});

	afterEach(() => {
		delete (document as { activeElement?: Element | null }).activeElement;
		document.body.replaceChildren();
		escape = undefined;
		vi.restoreAllMocks();
	});

	it("calls back for Escape pressed in a framed page inside its container", () => {
		const container = document.createElement("div");
		document.body.append(container);
		const onEscape = vi.fn();
		render(<Surface active container={() => container} onEscape={onEscape} />);

		focusFrameIn(container);
		act(() => escape?.());
		expect(onEscape).toHaveBeenCalledOnce();

		focusFrameIn(container, "webview");
		act(() => escape?.());
		expect(onEscape).toHaveBeenCalledTimes(2);
	});

	it("counts a page as held for its own report of a press main dispatched, after the surface closed on it", () => {
		const container = document.createElement("div");
		document.body.append(container);
		const view = render(<Surface active container={() => container} onEscape={() => view.rerender(<Surface active={false} container={() => container} onEscape={vi.fn()} />)} />);
		const page = focusFrameIn(container);
		expect(heldByEscapeSurface(page)).toBe(true);
		const now = vi.spyOn(performance, "now").mockReturnValue(1000);
		act(() => escape?.());
		// The surface closed on that press: nothing holds the page, but the page's report is the same press.
		expect(heldByEscapeSurface(page)).toBe(true);
		now.mockReturnValue(1000 + SAME_ESCAPE_MS);
		expect(heldByEscapeSurface(page)).toBe(false);
	});

	it("lets a layer over the page, such as a menu opened while focus stayed in it, take Escape first", () => {
		const container = document.createElement("div");
		document.body.append(container);
		const onEscape = vi.fn();
		render(<Surface active container={() => container} onEscape={onEscape} />);
		const page = focusFrameIn(container);
		const layer = vi.fn((event: KeyboardEvent) => event.preventDefault());
		document.addEventListener("keydown", layer, true);
		try {
			act(() => escape?.());
		} finally {
			document.removeEventListener("keydown", layer, true);
		}
		expect(layer).toHaveBeenCalledOnce();
		expect(layer.mock.calls[0][0]).toMatchObject({ key: "Escape", target: page });
		expect(onEscape).not.toHaveBeenCalled();
	});

	it("leaves Escape with focus in this document, or in a frame elsewhere, to its own handlers", () => {
		const container = document.createElement("div");
		const button = document.createElement("button");
		container.append(button);
		document.body.append(container);
		const onEscape = vi.fn();
		render(<Surface active container={() => container} onEscape={onEscape} />);

		button.focus();
		act(() => escape?.());
		focusFrameIn(document.body);
		act(() => escape?.());
		expect(onEscape).not.toHaveBeenCalled();
	});

	it("dispatches one press once and calls back only the innermost surface holding the page", () => {
		const outer = document.createElement("div"), inner = document.createElement("div");
		outer.append(inner); document.body.append(outer);
		const onOuter = vi.fn(), onInner = vi.fn();
		render(<><Surface active container={() => outer} onEscape={onOuter} /><Surface active container={() => inner} onEscape={onInner} /></>);
		expect(aoBridge.artifactEscape.onEscape).toHaveBeenCalledOnce();
		focusFrameIn(inner);
		const seen = vi.fn();
		document.addEventListener("keydown", seen, true);
		try { act(() => escape?.()); } finally { document.removeEventListener("keydown", seen, true); }
		expect(seen).toHaveBeenCalledOnce();
		expect(onInner).toHaveBeenCalledOnce(); expect(onOuter).not.toHaveBeenCalled();
	});

	it("calls back the enclosing surface when the page is outside the inner one", () => {
		const outer = document.createElement("div"), inner = document.createElement("div");
		outer.append(inner); document.body.append(outer);
		const onOuter = vi.fn(), onInner = vi.fn();
		render(<><Surface active container={() => outer} onEscape={onOuter} /><Surface active container={() => inner} onEscape={onInner} /></>);
		focusFrameIn(outer);
		act(() => escape?.());
		expect(onOuter).toHaveBeenCalledOnce(); expect(onInner).not.toHaveBeenCalled();
	});

	it("dispatches nothing when the innermost surface leaves the Escape to the page", () => {
		const outer = document.createElement("div"), inner = document.createElement("div");
		outer.append(inner); document.body.append(outer);
		const onOuter = vi.fn(), onInner = vi.fn(), leaves = vi.fn(() => true);
		function Inner() {
			useArtifactFrameEscape(true, () => inner, onInner, leaves);
			return null;
		}
		render(<><Surface active container={() => outer} onEscape={onOuter} /><Inner /></>);
		const page = focusFrameIn(inner);
		const seen = vi.fn();
		document.addEventListener("keydown", seen, true);
		try { act(() => escape?.()); } finally { document.removeEventListener("keydown", seen, true); }
		expect(leaves).toHaveBeenCalledWith(page);
		expect(seen).not.toHaveBeenCalled(); expect(onInner).not.toHaveBeenCalled(); expect(onOuter).not.toHaveBeenCalled();
	});

	it("does not listen while inactive", () => {
		const container = document.createElement("div");
		document.body.append(container);
		const onEscape = vi.fn();
		render(<Surface active={false} container={() => container} onEscape={onEscape} />);
		expect(escape).toBeUndefined();
	});

	it("keeps main reporting Escape until the last open surface closes", () => {
		const setArmed = vi.spyOn(aoBridge.artifactEscape, "setArmed");
		const container = () => null;
		const first = render(<Surface active container={container} onEscape={() => {}} />);
		const second = render(<Surface active container={container} onEscape={() => {}} />);
		expect(setArmed.mock.calls).toEqual([[true]]);

		first.unmount();
		expect(setArmed.mock.calls).toEqual([[true]]);
		second.unmount();
		expect(setArmed.mock.calls).toEqual([[true], [false]]);
	});
});
