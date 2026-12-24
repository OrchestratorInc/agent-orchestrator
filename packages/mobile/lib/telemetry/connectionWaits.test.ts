import { afterEach, describe, expect, it, vi } from "vitest";
import { MachineUnreachableError } from "../machineConnection";
import { setConnectionWaitSink, timeConnectionWait } from "./connectionWaits";
import { MOBILE_EVENTS } from "./events";
import { sanitizeMobileProperties } from "./sanitize";
import { noteBackgrounded, setUiUsageTracker } from "./uiUsageRegistry";
import type { UiUsageTracker } from "./uiUsage";

function clock() {
	let now = 5_000;
	return { now: () => now, advance: (ms: number) => { now += ms; } };
}

afterEach(() => setConnectionWaitSink(null));

describe("connection wait telemetry", () => {
	it("times an action that waited until the connection came back", async () => {
		const sink = vi.fn();
		setConnectionWaitSink(sink);
		const { now, advance } = clock();
		const config = { host: "h" };
		const result = await timeConnectionWait("send", async () => { advance(1_250); return config; }, now);
		expect(result).toBe(config);
		expect(sink).toHaveBeenCalledWith(MOBILE_EVENTS.connectionWaitFinished, { action: "send", outcome: "connected", waited_ms: 1_250 });
		// Every property is in the event's allowlist.
		expect(sanitizeMobileProperties(MOBILE_EVENTS.connectionWaitFinished, sink.mock.calls[0][1])).toEqual(sink.mock.calls[0][1]);
	});

	it("tells a machine that never answered from leaving the app, and from anything else", async () => {
		const sink = vi.fn();
		setConnectionWaitSink(sink);
		const { now } = clock();
		await expect(timeConnectionWait("steer", () => Promise.reject(new MachineUnreachableError("Mac")), now)).rejects.toBeInstanceOf(MachineUnreachableError);
		expect(sink).toHaveBeenLastCalledWith(MOBILE_EVENTS.connectionWaitFinished, expect.objectContaining({ action: "steer", outcome: "unreachable" }));

		// The store fails a waiting action when the app leaves the foreground, with the same error.
		await expect(timeConnectionWait("other", () => {
			noteBackgrounded();
			return Promise.reject(new MachineUnreachableError());
		}, now)).rejects.toThrow();
		expect(sink).toHaveBeenLastCalledWith(MOBILE_EVENTS.connectionWaitFinished, expect.objectContaining({ action: "other", outcome: "backgrounded" }));

		await expect(timeConnectionWait("send", () => Promise.reject(new Error("another machine")), now)).rejects.toThrow("another machine");
		expect(sink).toHaveBeenLastCalledWith(MOBILE_EVENTS.connectionWaitFinished, expect.objectContaining({ outcome: "failed" }));
	});

	// Telemetry switched on or off while an action waits starts a new window
	// for request timings, but the app never left: the wait's own error counts.
	it("reports a failed wait as failed when telemetry was switched while it waited", async () => {
		const sink = vi.fn();
		setConnectionWaitSink(sink);
		let switched: (() => void) | undefined;
		setUiUsageTracker({ onEnabledChange: (listener: () => void) => { switched = listener; return () => {}; } } as unknown as UiUsageTracker);
		const { now } = clock();
		await expect(timeConnectionWait("send", () => {
			switched!();
			return Promise.reject(new Error("needs an update"));
		}, now)).rejects.toThrow("needs an update");
		expect(sink).toHaveBeenLastCalledWith(MOBILE_EVENTS.connectionWaitFinished, expect.objectContaining({ outcome: "failed" }));
		setUiUsageTracker(null);
	});

	it("does nothing extra before telemetry starts", async () => {
		await expect(timeConnectionWait("send", async () => 1)).resolves.toBe(1);
	});
});
