import { act, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { useTabScrollEdges } from "./useTabScrollEdges";

// The session tab strip mounts through a portal after its owner rendered, so
// the hook must wire the wheel handler when the element appears, not only on
// the owner's first render.
function LateStrip() {
	const { scrollRef } = useTabScrollEdges();
	const [mounted, setMounted] = useState(false);
	return (
		<>
			<button onClick={() => setMounted(true)} type="button">
				Mount
			</button>
			{mounted ? <div data-testid="strip" ref={scrollRef} /> : null}
		</>
	);
}

describe("useTabScrollEdges", () => {
	it("scrolls a strip that mounts after the first render with the mouse wheel", () => {
		render(<LateStrip />);
		act(() => screen.getByRole("button", { name: "Mount" }).click());

		const strip = screen.getByTestId("strip");
		Object.defineProperty(strip, "scrollWidth", { configurable: true, value: 500 });
		Object.defineProperty(strip, "clientWidth", { configurable: true, value: 200 });
		let scrolledBy = 0;
		strip.scrollBy = ((options: ScrollToOptions) => {
			scrolledBy += options.left ?? 0;
		}) as typeof strip.scrollBy;

		const wheel = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: 40 });
		strip.dispatchEvent(wheel);

		expect(wheel.defaultPrevented).toBe(true);
		expect(scrolledBy).toBe(40);
	});
});

describe("useTabScrollEdges resize", () => {
	it("calls onResize when the strip's width changes, not for its first size", () => {
		let notify: (() => void) | undefined;
		const originalObserver = globalThis.ResizeObserver;
		const originalFrame = window.requestAnimationFrame;
		globalThis.ResizeObserver = class {
			constructor(callback: () => void) {
				notify = callback;
			}
			observe() {}
			unobserve() {}
			disconnect() {}
		} as unknown as typeof ResizeObserver;
		const frames: FrameRequestCallback[] = [];
		window.requestAnimationFrame = ((callback: FrameRequestCallback) => frames.push(callback)) as typeof window.requestAnimationFrame;
		const resize = () => {
			notify?.();
			for (const frame of frames.splice(0)) frame(0);
		};
		try {
			const onResize = vi.fn();
			function Strip() {
				const { scrollRef } = useTabScrollEdges([], { onResize });
				return <div data-testid="strip" ref={scrollRef} />;
			}
			render(<Strip />);
			const strip = screen.getByTestId("strip");
			let width = 400;
			Object.defineProperty(strip, "clientWidth", { configurable: true, get: () => width });

			act(resize);
			expect(onResize).not.toHaveBeenCalled();

			act(resize);
			expect(onResize).not.toHaveBeenCalled();

			width = 240;
			act(resize);
			expect(onResize).toHaveBeenCalledTimes(1);
		} finally {
			globalThis.ResizeObserver = originalObserver;
			window.requestAnimationFrame = originalFrame;
		}
	});
});
