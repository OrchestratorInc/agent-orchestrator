import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appPresence, type PresenceLevel } from "./app-presence";
import { aoBridge } from "./bridge";

describe("app presence", () => {
	let hidden = false;
	let fromMain: ((presence: PresenceLevel) => void) | undefined;

	function setHidden(next: boolean): void {
		hidden = next;
		document.dispatchEvent(new Event("visibilitychange"));
	}

	beforeEach(() => {
		hidden = false;
		Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
		vi.spyOn(aoBridge.attention, "onPresenceChange").mockImplementation((listener) => {
			fromMain = listener;
			return () => {
				fromMain = undefined;
			};
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("is away while the page is hidden, follows the main process otherwise, and ignores an answer older than a change", async () => {
		let answer: (presence: PresenceLevel) => void = () => undefined;
		vi.spyOn(aoBridge.attention, "getPresence").mockReturnValue(new Promise((resolve) => {
			answer = resolve;
		}));
		const changed = vi.fn();
		const stop = appPresence.subscribe(changed);
		expect(appPresence.level()).toBe("active");
		setHidden(true);
		expect(appPresence.level()).toBe("away");
		// A hidden page is away whatever the main process says.
		fromMain?.("idle");
		expect(appPresence.level()).toBe("away");
		setHidden(false);
		expect(appPresence.level()).toBe("idle");
		fromMain?.("away");
		expect(appPresence.level()).toBe("away");
		answer("active");
		await Promise.resolve();
		await Promise.resolve();
		expect(appPresence.level()).toBe("away");
		fromMain?.("active");
		expect(appPresence.level()).toBe("active");
		expect(changed).toHaveBeenCalledTimes(5);
		stop();
		expect(fromMain).toBeUndefined();
	});
});
