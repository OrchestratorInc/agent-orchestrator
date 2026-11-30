import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRESENCE_ACTIVE_WINDOW_MS, PRESENCE_INTERVAL_MS, PRESENCE_PROMPT_MS, useCloudSessionPresence } from "./useCloudSessionPresence";

const touch = vi.hoisted(() => vi.fn());
vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({ client: { touchSessionPresence: touch }, ready: true, baseUrl: "https://cp.test" }),
}));

function lastInputIdle(): number | undefined {
	return (touch.mock.lastCall?.[2] as { inputIdleMs?: number } | undefined)?.inputIdleMs;
}

describe("useCloudSessionPresence", () => {
	let view: HTMLDivElement;
	let outside: HTMLButtonElement;
	beforeEach(() => {
		vi.useFakeTimers();
		touch.mockReset().mockResolvedValue(undefined);
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
		view = document.createElement("div");
		view.appendChild(document.createElement("textarea"));
		outside = document.createElement("button");
		document.body.append(view, outside);
	});
	afterEach(() => {
		view.remove();
		outside.remove();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("beats on mount and every interval while the person is using the session", () => {
		const { unmount } = renderHook(() => useCloudSessionPresence("org-1", "session-1", true, { current: view }));
		expect(touch).toHaveBeenCalledTimes(1);
		expect(touch).toHaveBeenLastCalledWith("org-1", "session-1", expect.objectContaining({ inputIdleMs: 0 }));
		// Typing in the terminal or composer inside the view, soon after the last
		// beat: reported at the next one, with its age.
		vi.advanceTimersByTime(20_000);
		view.firstChild?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a" }));
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS - 20_000);
		expect(touch).toHaveBeenCalledTimes(2);
		expect(lastInputIdle()).toBe(PRESENCE_INTERVAL_MS - 20_000);
		unmount();
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS * 3);
		expect(touch).toHaveBeenCalledTimes(2);
	});

	it("stops once nobody has used the view for the active window, and reports the next input at once", () => {
		renderHook(() => useCloudSessionPresence("org-1", "session-1", true, { current: view }));
		vi.advanceTimersByTime(PRESENCE_ACTIVE_WINDOW_MS);
		const beats = touch.mock.calls.length;
		expect(lastInputIdle()).toBeLessThanOrEqual(PRESENCE_ACTIVE_WINDOW_MS);
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS * 10);
		expect(touch).toHaveBeenCalledTimes(beats);

		// Input outside the session's view is not use of the session.
		outside.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS);
		expect(touch).toHaveBeenCalledTimes(beats);

		// Scrolling the conversation is, and is reported without waiting for the next beat.
		view.dispatchEvent(new WheelEvent("wheel", { bubbles: true }));
		expect(touch).toHaveBeenCalledTimes(beats + 1);
		expect(lastInputIdle()).toBe(0);
		// More input soon after waits for the beat.
		vi.advanceTimersByTime(PRESENCE_PROMPT_MS / 2);
		view.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
		expect(touch).toHaveBeenCalledTimes(beats + 1);
	});

	it("stays quiet when the window is not focused or the session is not cloud", () => {
		vi.mocked(document.hasFocus).mockReturnValue(false);
		const unfocused = renderHook(() => useCloudSessionPresence("org-1", "session-1", true, { current: view }));
		view.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "a" }));
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS * 2);
		expect(touch).not.toHaveBeenCalled();
		unfocused.unmount();

		vi.mocked(document.hasFocus).mockReturnValue(true);
		renderHook(() => useCloudSessionPresence(undefined, undefined, false));
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS);
		expect(touch).not.toHaveBeenCalled();
	});
});
