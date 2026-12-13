// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearQuickDetailsEntry, markQuickDetailsEntry, quickDetailsEntryPending } from "./quick-details-entry";

describe("quick details entry", () => {
	afterEach(() => {
		clearQuickDetailsEntry("local:s1");
		vi.useRealTimers();
	});

	it("stays pending until cleared", () => {
		markQuickDetailsEntry("local:s1");
		expect(quickDetailsEntryPending("local:s1")).toBe(true);
		expect(quickDetailsEntryPending("local:s2")).toBe(false);
		clearQuickDetailsEntry("local:s1");
		expect(quickDetailsEntryPending("local:s1")).toBe(false);
	});

	it("expires when the session's view never shows", () => {
		vi.useFakeTimers();
		markQuickDetailsEntry("local:s1");
		vi.advanceTimersByTime(10_001);
		expect(quickDetailsEntryPending("local:s1")).toBe(false);
	});
});
