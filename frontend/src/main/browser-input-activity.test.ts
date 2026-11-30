import { describe, expect, it, vi } from "vitest";
import { BROWSER_INPUT_ACTIVITY_THROTTLE_MS } from "../shared/browser-input-activity";
import { createBrowserInputActivityRelay } from "./browser-input-activity";

type InputListener = (event: unknown, input: { type: string }) => void;

function fakeContents() {
	const listeners: InputListener[] = [];
	return {
		contents: { on: vi.fn((channel: string, listener: InputListener) => { if (channel === "input-event") listeners.push(listener); }) },
		input: (type: string) => listeners.forEach((listener) => listener({}, { type })),
	};
}

describe("createBrowserInputActivityRelay", () => {
	it("sends a session's use of its Browser tab at most once per throttle window, across its tabs", () => {
		let now = 1_000_000;
		const send = vi.fn();
		const relay = createBrowserInputActivityRelay(send, () => now);
		const first = fakeContents();
		const second = fakeContents();
		relay.watch(first.contents as never, () => "session-1");
		relay.watch(second.contents as never, () => "session-1");

		first.input("rawKeyDown");
		expect(send).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenLastCalledWith("session-1");
		now += 10_000;
		second.input("mouseDown");
		first.input("mouseWheel");
		expect(send).toHaveBeenCalledTimes(1);
		now += BROWSER_INPUT_ACTIVITY_THROTTLE_MS;
		second.input("gestureScrollBegin");
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("does not count pointer movement or releases, and keeps sessions apart", () => {
		const send = vi.fn();
		const relay = createBrowserInputActivityRelay(send, () => 5_000);
		const page = fakeContents();
		const other = fakeContents();
		let owner: string | undefined = "session-1";
		relay.watch(page.contents as never, () => owner);
		relay.watch(other.contents as never, () => "session-2");
		for (const type of ["mouseMove", "mouseUp", "keyUp", "char", "mouseEnter"]) page.input(type);
		expect(send).not.toHaveBeenCalled();
		page.input("keyDown");
		other.input("keyDown");
		expect(send.mock.calls).toEqual([["session-1"], ["session-2"]]);
		// A tab no longer in a session (closed or replaced) reports nothing.
		owner = undefined;
		page.input("mouseDown");
		expect(send).toHaveBeenCalledTimes(2);
	});
});
