import { afterEach, describe, expect, it, vi } from "vitest";
import { MachineUnreachableError } from "../machineConnection";
import { setConnectionWaitSink, timeConnectionWait } from "./connectionWaits";
import { MOBILE_EVENTS } from "./events";
import { sanitizeMobileProperties } from "./sanitize";
import { noteBackgrounded } from "./uiUsageRegistry";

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

	it("does nothing extra before telemetry starts", async () => {
		await expect(timeConnectionWait("send", async () => 1)).resolves.toBe(1);
	});
});
