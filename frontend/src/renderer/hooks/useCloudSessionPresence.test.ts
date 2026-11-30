import { act, fireEvent, render, renderHook } from "@testing-library/react";
import { createElement } from "react";
import { createPortal } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PRESENCE_ACTIVE_WINDOW_MS, PRESENCE_INTERVAL_MS, PRESENCE_PROMPT_MS, useCloudSessionPresence } from "./useCloudSessionPresence";

const touch = vi.hoisted(() => vi.fn());
vi.mock("./useCloudCp", () => ({
	useCloudCp: () => ({ client: { touchSessionPresence: touch }, ready: true, baseUrl: "https://cp.test" }),
}));

function lastInputIdle(): number | undefined {
	return (touch.mock.lastCall?.[2] as { inputIdleMs?: number } | undefined)?.inputIdleMs;
}

/** A session view: the hook's handlers on its root, a composer in it, and a part it portals to <body> (the maximized Files view). */
function SessionViewProbe({ enabled = true, browserShown = false }: { enabled?: boolean; browserShown?: boolean }) {
	const input = useCloudSessionPresence(enabled ? "org-1" : undefined, enabled ? "session-1" : undefined, enabled, browserShown);
	return createElement(
		"div",
		{ ...input, "data-testid": "view" },
		createElement("textarea", { "data-testid": "composer" }),
		createPortal(createElement("button", { "data-testid": "popout" }), document.body),
	);
}

describe("useCloudSessionPresence", () => {
	let outside: HTMLButtonElement;
	beforeEach(() => {
		vi.useFakeTimers();
		touch.mockReset().mockResolvedValue(undefined);
		vi.spyOn(document, "hasFocus").mockReturnValue(true);
		outside = document.createElement("button");
		document.body.append(outside);
	});
	afterEach(() => {
		outside.remove();
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("beats on mount and every interval while the person is using the session", () => {
		const { getByTestId, unmount } = render(createElement(SessionViewProbe));
		expect(touch).toHaveBeenCalledTimes(1);
		expect(touch).toHaveBeenLastCalledWith("org-1", "session-1", expect.objectContaining({ inputIdleMs: 0 }));
		// Typing in the terminal or composer inside the view, soon after the last
		// beat: reported at the next one, with its age.
		vi.advanceTimersByTime(20_000);
		fireEvent.keyDown(getByTestId("composer"), { key: "a" });
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS - 20_000);
		expect(touch).toHaveBeenCalledTimes(2);
		expect(lastInputIdle()).toBe(PRESENCE_INTERVAL_MS - 20_000);
		unmount();
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS * 3);
		expect(touch).toHaveBeenCalledTimes(2);
	});

	it("stops once nobody has used the view for the active window, and reports the next input at once", () => {
		const { getByTestId } = render(createElement(SessionViewProbe));
		vi.advanceTimersByTime(PRESENCE_ACTIVE_WINDOW_MS);
		const beats = touch.mock.calls.length;
		expect(lastInputIdle()).toBeLessThanOrEqual(PRESENCE_ACTIVE_WINDOW_MS);
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS * 10);
		expect(touch).toHaveBeenCalledTimes(beats);

		// Input outside the session's view is not use of the session.
		fireEvent.pointerDown(outside);
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS);
		expect(touch).toHaveBeenCalledTimes(beats);

		// Scrolling the conversation is, and is reported without waiting for the next beat.
		fireEvent.wheel(getByTestId("view"));
		expect(touch).toHaveBeenCalledTimes(beats + 1);
		expect(lastInputIdle()).toBe(0);
		// More input soon after waits for the beat.
		vi.advanceTimersByTime(PRESENCE_PROMPT_MS / 2);
		fireEvent.pointerDown(getByTestId("composer"));
		expect(touch).toHaveBeenCalledTimes(beats + 1);
	});

	it("counts input in a part of the view portaled out of it, such as the maximized Files view", () => {
		const { getByTestId } = render(createElement(SessionViewProbe));
		vi.advanceTimersByTime(PRESENCE_ACTIVE_WINDOW_MS + PRESENCE_INTERVAL_MS * 2);
		const beats = touch.mock.calls.length;
		const popout = getByTestId("popout");
		expect(getByTestId("view").contains(popout)).toBe(false);
		fireEvent.pointerDown(popout);
		expect(touch).toHaveBeenCalledTimes(beats + 1);
		expect(lastInputIdle()).toBe(0);
	});

	it("stays quiet when the window is not focused or the session is not cloud", () => {
		vi.mocked(document.hasFocus).mockReturnValue(false);
		const unfocused = render(createElement(SessionViewProbe));
		fireEvent.keyDown(unfocused.getByTestId("composer"), { key: "a" });
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS * 2);
		expect(touch).not.toHaveBeenCalled();
		unfocused.unmount();

		vi.mocked(document.hasFocus).mockReturnValue(true);
		const notCloud = render(createElement(SessionViewProbe, { enabled: false }));
		fireEvent.keyDown(notCloud.getByTestId("composer"), { key: "a" });
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS);
		expect(touch).not.toHaveBeenCalled();
		notCloud.unmount();

		renderHook(() => useCloudSessionPresence(undefined, undefined, false));
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS);
		expect(touch).not.toHaveBeenCalled();
	});
});

describe("useCloudSessionPresence and the Browser tab", () => {
	const relays = new Set<(sessionId: string) => void>();
	beforeEach(() => {
		vi.useFakeTimers();
		touch.mockReset().mockResolvedValue(undefined);
		relays.clear();
		// The person is in the Browser tab's native view: this document has no focus.
		vi.spyOn(document, "hasFocus").mockReturnValue(false);
		vi.spyOn(window.ao!.browser, "onInputActivity").mockImplementation((listener) => {
			relays.add(listener);
			return () => relays.delete(listener);
		});
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});
	const relay = (sessionId: string) => act(() => relays.forEach((listener) => listener(sessionId)));

	it("counts use of the session's shown Browser tab as input, though focus is in its native view", () => {
		const { unmount } = render(createElement(SessionViewProbe, { browserShown: true }));
		expect(touch).not.toHaveBeenCalled();
		relay("another-session");
		expect(touch).not.toHaveBeenCalled();
		relay("session-1");
		expect(touch).toHaveBeenCalledTimes(1);
		expect(lastInputIdle()).toBe(0);
		// The periodic beat carries on while that use is recent, with its age.
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS);
		expect(touch).toHaveBeenCalledTimes(2);
		expect(lastInputIdle()).toBe(PRESENCE_INTERVAL_MS);
		unmount();
		expect(relays.size).toBe(0);
	});

	it("does not count it while the session's Browser tab is not the one shown", () => {
		render(createElement(SessionViewProbe, { browserShown: false }));
		relay("session-1");
		vi.advanceTimersByTime(PRESENCE_INTERVAL_MS * 2);
		expect(touch).not.toHaveBeenCalled();
	});
});
