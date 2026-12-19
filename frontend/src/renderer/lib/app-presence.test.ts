import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appPresence } from "./app-presence";
import { aoBridge } from "./bridge";

describe("app presence", () => {
	let hidden = false;
	let fromMain: ((present: boolean) => void) | undefined;

	function setHidden(next: boolean): void {
		hidden = next;
		document.dispatchEvent(new Event("visibilitychange"));
	}

	beforeEach(() => {
		hidden = false;
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
		vi.spyOn(aoBridge.attention, "onPresentChange").mockImplementation((listener) => {
			fromMain = listener;
			return () => {
				fromMain = undefined;
			};
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("needs a visible page and someone at the computer, and ignores an answer older than a change", async () => {
		let answer: (present: boolean) => void = () => undefined;
		vi.spyOn(aoBridge.attention, "getPresent").mockReturnValue(new Promise((resolve) => {
			answer = resolve;
		}));
		const changed = vi.fn();
		const stop = appPresence.subscribe(changed);
		expect(appPresence.present()).toBe(true);
		setHidden(true);
		expect(appPresence.present()).toBe(false);
		setHidden(false);
		fromMain?.(false);
		expect(appPresence.present()).toBe(false);
		answer(true);
		await Promise.resolve();
		await Promise.resolve();
		expect(appPresence.present()).toBe(false);
		fromMain?.(true);
		expect(appPresence.present()).toBe(true);
		expect(changed).toHaveBeenCalledTimes(4);
		stop();
		expect(fromMain).toBeUndefined();
	});
});
