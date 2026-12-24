import { describe, expect, it, vi } from "vitest";
import { leaveThroughHold } from "./navigationHold";

describe("leaveThroughHold", () => {
	it("lets go of the hold at once and leaves two frames later", () => {
		const frames: Array<() => void> = [];
		const order: string[] = [];
		leaveThroughHold(() => order.push("let go"), () => order.push("leave"), (callback) => frames.push(callback));
		expect(order).toEqual(["let go"]);
		frames.shift()!();
		expect(order).toEqual(["let go"]);
		frames.shift()!();
		expect(order).toEqual(["let go", "leave"]);
		expect(frames).toHaveLength(0);
	});

	it("uses requestAnimationFrame by default", () => {
		const raf = vi.fn((callback: () => void) => { callback(); return 0; });
		vi.stubGlobal("requestAnimationFrame", raf);
		const leave = vi.fn();
		leaveThroughHold(() => {}, leave);
		expect(raf).toHaveBeenCalledTimes(2);
		expect(leave).toHaveBeenCalledOnce();
		vi.unstubAllGlobals();
	});
});
