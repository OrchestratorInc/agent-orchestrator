import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLOUD_SESSION_ACTIVE_WINDOW_MS, cloudSessionInUse, noteCloudSessionInput, resetCloudSessionUseForTests, useCloudSessionInUse } from "./cloud-session-use";

describe("cloud session use", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		resetCloudSessionUseForTests();
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("is in use only with recent input in a focused window", () => {
		expect(cloudSessionInUse("session-1")).toBe(false);
		noteCloudSessionInput("session-1");
		expect(cloudSessionInUse("session-1")).toBe(true);
		expect(cloudSessionInUse("session-2")).toBe(false);
		vi.mocked(document.hasFocus).mockReturnValue(false);
		expect(cloudSessionInUse("session-1")).toBe(false);
		vi.mocked(document.hasFocus).mockReturnValue(true);
		vi.advanceTimersByTime(CLOUD_SESSION_ACTIVE_WINDOW_MS + 1);
		expect(cloudSessionInUse("session-1")).toBe(false);
	});

	it("counts use of the session's Browser tab, whose view holds focus outside the window", () => {
		vi.mocked(document.hasFocus).mockReturnValue(false);
		noteCloudSessionInput("session-1", Date.now(), true);
		expect(cloudSessionInUse("session-1")).toBe(true);
	});

	it("re-renders a reader when the active window ends, on input after it, and on focus changes", () => {
		const { result } = renderHook(() => useCloudSessionInUse("session-1"));
		expect(result.current).toBe(false);
		act(() => noteCloudSessionInput("session-1"));
		expect(result.current).toBe(true);
		act(() => { vi.advanceTimersByTime(CLOUD_SESSION_ACTIVE_WINDOW_MS + 2); });
		expect(result.current).toBe(false);
		act(() => noteCloudSessionInput("session-1"));
		expect(result.current).toBe(true);
		vi.mocked(document.hasFocus).mockReturnValue(false);
		act(() => { window.dispatchEvent(new Event("blur")); });
		expect(result.current).toBe(false);
		vi.mocked(document.hasFocus).mockReturnValue(true);
		act(() => { window.dispatchEvent(new Event("focus")); });
		expect(result.current).toBe(true);
	});
});
