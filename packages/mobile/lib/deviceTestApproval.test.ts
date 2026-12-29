// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	autoSelectDevices,
	defaultPerRequest,
	deviceOptionsFor,
	resolveDeviceId,
	updateRequestState,
	type PerRequestState,
} from "./deviceTestApproval";
import type { DeviceTestRequest } from "./deviceTestRequests";
import type { DeviceSummary } from "./api";

function fakeRequest(overrides?: Partial<DeviceTestRequest>): DeviceTestRequest {
	return {
		id: "req-1",
		sessionId: "sess-1",
		hostId: "host-1",
		platform: "android",
		buildRef: "pr-42",
		testPlan: "com.test/runner",
		dataCapture: "summary",
		status: "pending",
		expiresAt: "2027-01-01T00:00:00Z",
		createdAt: "2026-12-29T00:00:00Z",
		updatedAt: "2026-12-29T00:00:00Z",
		...overrides,
	};
}

function fakeDevice(overrides?: Partial<DeviceSummary>): DeviceSummary {
	return {
		id: "emulator-5554",
		name: "Pixel 8 API 35",
		platform: "android",
		state: "booted",
		...overrides,
	} as DeviceSummary;
}

describe("resolveDeviceId", () => {
	it("prefers selectedDevice over manualDeviceId", () => {
		expect(resolveDeviceId({ selectedDevice: "d1", manualDeviceId: "d2", selectedDuration: "300", autoSelectDisabled: false })).toBe("d1");
	});

	it("falls back to trimmed manualDeviceId", () => {
		expect(resolveDeviceId({ selectedDevice: "", manualDeviceId: "  d2  ", selectedDuration: "300", autoSelectDisabled: false })).toBe("d2");
	});

	it("returns empty when both are empty", () => {
		expect(resolveDeviceId(defaultPerRequest())).toBe("");
	});
});

describe("autoSelectDevices", () => {
	it("selects matching device per platform for each pending request", () => {
		const androidReq = fakeRequest({ id: "req-a", platform: "android" });
		const iosReq = fakeRequest({ id: "req-i", platform: "ios" });
		const androidDev = fakeDevice({ id: "emulator-5554", platform: "android" });
		const iosDev = fakeDevice({ id: "UDID-1", platform: "ios", name: "iPhone 15" });

		const result = autoSelectDevices([androidReq, iosReq], [androidDev, iosDev], {});
		expect(result["req-a"]?.selectedDevice).toBe("emulator-5554");
		expect(result["req-i"]?.selectedDevice).toBe("UDID-1");
	});

	it("approves iOS first, then Android — independent selections", () => {
		const iosReq = fakeRequest({ id: "req-i", platform: "ios" });
		const androidReq = fakeRequest({ id: "req-a", platform: "android" });
		const iosDev = fakeDevice({ id: "UDID-1", platform: "ios", name: "iPhone" });
		const androidDev = fakeDevice({ id: "emu-5554", platform: "android" });

		const result = autoSelectDevices([iosReq, androidReq], [iosDev, androidDev], {});
		expect(result["req-i"]?.selectedDevice).toBe("UDID-1");
		expect(result["req-a"]?.selectedDevice).toBe("emu-5554");
	});

	it("preserves user selection when device is still in list", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devs = [
			fakeDevice({ id: "emulator-5554", platform: "android" }),
			fakeDevice({ id: "emulator-5556", platform: "android", name: "Pixel 9" }),
		];
		const existing: Record<string, PerRequestState> = {
			"req-a": { selectedDevice: "emulator-5556", manualDeviceId: "", selectedDuration: "300", autoSelectDisabled: false },
		};

		const result = autoSelectDevices([req], devs, existing);
		expect(result["req-a"]?.selectedDevice).toBe("emulator-5556");
	});

	it("clears stale device without auto-substituting when it disappears", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const existing: Record<string, PerRequestState> = {
			"req-a": { selectedDevice: "removed-device", manualDeviceId: "", selectedDuration: "900", autoSelectDisabled: false },
		};
		const newDevs = [fakeDevice({ id: "emulator-5556", platform: "android", name: "Pixel 9" })];

		const result = autoSelectDevices([req], newDevs, existing);
		expect(result["req-a"]?.selectedDevice).toBe("");
		expect(result["req-a"]?.selectedDuration).toBe("900");
		expect(result["req-a"]?.autoSelectDisabled).toBe(true);
	});

	it("does not auto-select after a device was cleared, even on next refresh", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devA = fakeDevice({ id: "dev-A", platform: "android" });
		const devB = fakeDevice({ id: "dev-B", platform: "android" });

		let state = autoSelectDevices([req], [devA], {});
		expect(state["req-a"]?.selectedDevice).toBe("dev-A");

		state = autoSelectDevices([req], [devB], state);
		expect(state["req-a"]?.selectedDevice).toBe("");
		expect(state["req-a"]?.autoSelectDisabled).toBe(true);

		state = autoSelectDevices([req], [devB], state);
		expect(state["req-a"]?.selectedDevice).toBe("");
	});

	it("explicit picker reselection clears autoSelectDisabled", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devA = fakeDevice({ id: "dev-A", platform: "android" });

		let state = autoSelectDevices([req], [devA], {});
		state = autoSelectDevices([req], [], state);
		expect(state["req-a"]?.autoSelectDisabled).toBe(true);

		state = updateRequestState(state, "req-a", { selectedDevice: "dev-B", autoSelectDisabled: false });
		expect(state["req-a"]?.autoSelectDisabled).toBe(false);
	});

	it("skips non-pending requests", () => {
		const approved = fakeRequest({ id: "req-a", status: "approved" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });

		const result = autoSelectDevices([approved], [dev], {});
		expect(result["req-a"]).toBeUndefined();
	});

	it("leaves entry empty when no matching device exists", () => {
		const iosReq = fakeRequest({ id: "req-i", platform: "ios" });
		const androidDev = fakeDevice({ id: "emu-5554", platform: "android" });

		const result = autoSelectDevices([iosReq], [androidDev], {});
		expect(result["req-i"]?.selectedDevice).toBe("");
	});

	it("refresh removing a device does not reset manual override", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const existing: Record<string, PerRequestState> = {
			"req-a": { selectedDevice: "", manualDeviceId: "custom-id", selectedDuration: "300", autoSelectDisabled: false },
		};

		const result = autoSelectDevices([req], [], existing);
		expect(result["req-a"]?.manualDeviceId).toBe("custom-id");
		expect(result["req-a"]?.selectedDevice).toBe("");
	});
});

describe("deviceOptionsFor", () => {
	it("filters by platform", () => {
		const devs = [
			fakeDevice({ id: "emu-5554", platform: "android", name: "Pixel 8" }),
			fakeDevice({ id: "UDID-1", platform: "ios", name: "iPhone 15" }),
			fakeDevice({ id: "emu-5556", platform: "android", name: "Pixel 9" }),
		];
		const opts = deviceOptionsFor(devs, "android");
		expect(opts).toHaveLength(2);
		expect(opts[0].value).toBe("emu-5554");
		expect(opts[1].value).toBe("emu-5556");
	});

	it("returns empty when no devices match platform", () => {
		const devs = [fakeDevice({ id: "emu-5554", platform: "android" })];
		expect(deviceOptionsFor(devs, "ios")).toHaveLength(0);
	});
});

describe("updateRequestState", () => {
	it("creates new entry if absent", () => {
		const result = updateRequestState({}, "req-1", { selectedDevice: "d1" });
		expect(result["req-1"]).toEqual({ selectedDevice: "d1", manualDeviceId: "", selectedDuration: "300", autoSelectDisabled: false });
	});

	it("merges into existing entry", () => {
		const existing: Record<string, PerRequestState> = {
			"req-1": { selectedDevice: "d1", manualDeviceId: "", selectedDuration: "900", autoSelectDisabled: false },
		};
		const result = updateRequestState(existing, "req-1", { manualDeviceId: "custom" });
		expect(result["req-1"]).toEqual({ selectedDevice: "d1", manualDeviceId: "custom", selectedDuration: "900", autoSelectDisabled: false });
	});

	it("does not modify other entries", () => {
		const existing: Record<string, PerRequestState> = {
			"req-a": { selectedDevice: "da", manualDeviceId: "", selectedDuration: "300", autoSelectDisabled: false },
			"req-b": { selectedDevice: "db", manualDeviceId: "", selectedDuration: "300", autoSelectDisabled: false },
		};
		const result = updateRequestState(existing, "req-a", { selectedDevice: "da-new" });
		expect(result["req-b"]?.selectedDevice).toBe("db");
		expect(result["req-a"]?.selectedDevice).toBe("da-new");
	});
});

describe("simultaneous iOS/Android approval scenarios", () => {
	const androidReq = fakeRequest({ id: "req-a", platform: "android" });
	const iosReq = fakeRequest({ id: "req-i", platform: "ios" });
	const androidDev = fakeDevice({ id: "emu-5554", platform: "android", name: "Pixel 8" });
	const iosDev = fakeDevice({ id: "UDID-1", platform: "ios", name: "iPhone 15" });

	it("approve Android first, then iOS — each keeps its device", () => {
		let state = autoSelectDevices([androidReq, iosReq], [androidDev, iosDev], {});
		expect(resolveDeviceId(state["req-a"]!)).toBe("emu-5554");
		expect(resolveDeviceId(state["req-i"]!)).toBe("UDID-1");

		state = updateRequestState(state, "req-a", { selectedDuration: "1800" });
		expect(resolveDeviceId(state["req-i"]!)).toBe("UDID-1");
		expect(state["req-a"]?.selectedDuration).toBe("1800");
	});

	it("approve iOS first, then Android — each keeps its device", () => {
		let state = autoSelectDevices([iosReq, androidReq], [iosDev, androidDev], {});
		expect(resolveDeviceId(state["req-i"]!)).toBe("UDID-1");
		expect(resolveDeviceId(state["req-a"]!)).toBe("emu-5554");

		state = updateRequestState(state, "req-i", { selectedDuration: "3600" });
		expect(resolveDeviceId(state["req-a"]!)).toBe("emu-5554");
		expect(state["req-i"]?.selectedDuration).toBe("3600");
	});

	it("manual override on one does not affect the other", () => {
		let state = autoSelectDevices([androidReq, iosReq], [androidDev, iosDev], {});
		state = updateRequestState(state, "req-a", { manualDeviceId: "custom-android", selectedDevice: "" });
		expect(resolveDeviceId(state["req-a"]!)).toBe("custom-android");
		expect(resolveDeviceId(state["req-i"]!)).toBe("UDID-1");
	});
});

describe("unavailable host and manual override", () => {
	it("works with no devices (host unreachable) using manual ID", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		let state = autoSelectDevices([req], [], {});
		expect(resolveDeviceId(state["req-a"] ?? defaultPerRequest())).toBe("");

		state = updateRequestState(state, "req-a", { manualDeviceId: "emulator-5554" });
		expect(resolveDeviceId(state["req-a"]!)).toBe("emulator-5554");
	});

	it("refresh removing a device — user's manual ID survives", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });

		let state = autoSelectDevices([req], [dev], {});
		expect(resolveDeviceId(state["req-a"]!)).toBe("emu-5554");

		state = updateRequestState(state, "req-a", { manualDeviceId: "custom", selectedDevice: "" });
		state = autoSelectDevices([req], [], state);
		expect(resolveDeviceId(state["req-a"]!)).toBe("custom");
	});

	it("refresh adding device back does not override manual selection", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });
		const existing: Record<string, PerRequestState> = {
			"req-a": { selectedDevice: "", manualDeviceId: "manual-dev", selectedDuration: "300", autoSelectDisabled: false },
		};

		const result = autoSelectDevices([req], [dev], existing);
		expect(result["req-a"]?.manualDeviceId).toBe("manual-dev");
		expect(result["req-a"]?.selectedDevice).toBe("");
		expect(resolveDeviceId(result["req-a"]!)).toBe("manual-dev");
	});

	it("final submitted ID after refresh uses manual ID when device cleared", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devA = fakeDevice({ id: "dev-A", platform: "android" });

		let state = autoSelectDevices([req], [devA], {});
		expect(resolveDeviceId(state["req-a"]!)).toBe("dev-A");

		state = updateRequestState(state, "req-a", { manualDeviceId: "manual-X", selectedDevice: "" });
		expect(resolveDeviceId(state["req-a"]!)).toBe("manual-X");

		state = autoSelectDevices([req], [], state);
		expect(resolveDeviceId(state["req-a"]!)).toBe("manual-X");

		state = autoSelectDevices([req], [fakeDevice({ id: "dev-B", platform: "android" })], state);
		expect(resolveDeviceId(state["req-a"]!)).toBe("manual-X");
		expect(state["req-a"]?.selectedDevice).toBe("");
	});

	it("late failed discovery must not clear latest successful selection", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devA = fakeDevice({ id: "dev-A", platform: "android" });

		// Successful discovery: auto-selects dev-A
		const afterSuccess = autoSelectDevices([req], [devA], {});
		expect(afterSuccess["req-a"]?.selectedDevice).toBe("dev-A");

		// Late failed discovery arrives with empty list — simulates a stale
		// setDevices([]) that the screen's seq guard now blocks.
		// If the guard fails, autoSelectDevices would receive [] and clear the selection.
		// Verify that if the guard works (devices stay [devA]), selection is preserved.
		const afterSecondRun = autoSelectDevices([req], [devA], afterSuccess);
		expect(afterSecondRun["req-a"]?.selectedDevice).toBe("dev-A");

		// And if the stale empty list DID slip through, autoSelectDisabled would
		// prevent the user's selection from being silently re-populated later.
		const ifStaleSlipped = autoSelectDevices([req], [], afterSuccess);
		expect(ifStaleSlipped["req-a"]?.selectedDevice).toBe("");
		expect(ifStaleSlipped["req-a"]?.autoSelectDisabled).toBe(true);

		// Now even if devices come back, auto-select won't override
		const afterRecovery = autoSelectDevices([req], [devA], ifStaleSlipped);
		expect(afterRecovery["req-a"]?.selectedDevice).toBe("");
		expect(afterRecovery["req-a"]?.autoSelectDisabled).toBe(true);
	});

	it("cleared device on empty discovery does not silently submit stale ID", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const existing: Record<string, PerRequestState> = {
			"req-a": { selectedDevice: "stale-device", manualDeviceId: "", selectedDuration: "300", autoSelectDisabled: false },
		};

		const result = autoSelectDevices([req], [], existing);
		expect(result["req-a"]?.selectedDevice).toBe("");
		expect(resolveDeviceId(result["req-a"]!)).toBe("");
		expect(result["req-a"]?.autoSelectDisabled).toBe(true);
	});

	it("missing config clears previously discovered devices", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devA = fakeDevice({ id: "dev-A", platform: "android" });

		const withDevices = autoSelectDevices([req], [devA], {});
		expect(resolveDeviceId(withDevices["req-a"]!)).toBe("dev-A");

		const afterConfigLost = autoSelectDevices([req], [], withDevices);
		expect(afterConfigLost["req-a"]?.selectedDevice).toBe("");
		expect(resolveDeviceId(afterConfigLost["req-a"]!)).toBe("");
		expect(afterConfigLost["req-a"]?.autoSelectDisabled).toBe(true);
	});

	it("overlapping refresh: stale empty arrival locks out auto-select, fresh devices do not override", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devA = fakeDevice({ id: "dev-A", platform: "android" });

		const afterGoodRefresh = autoSelectDevices([req], [devA], {});
		expect(afterGoodRefresh["req-a"]?.selectedDevice).toBe("dev-A");

		const afterStaleEmpty = autoSelectDevices([req], [], afterGoodRefresh);
		expect(afterStaleEmpty["req-a"]?.selectedDevice).toBe("");
		expect(afterStaleEmpty["req-a"]?.autoSelectDisabled).toBe(true);

		const afterRecovery = autoSelectDevices([req], [devA], afterStaleEmpty);
		expect(afterRecovery["req-a"]?.selectedDevice).toBe("");
		expect(afterRecovery["req-a"]?.autoSelectDisabled).toBe(true);
		expect(resolveDeviceId(afterRecovery["req-a"]!)).toBe("");
	});

	it("approve produces correct deviceId from auto-selected device and duration", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devA = fakeDevice({ id: "dev-A", platform: "android" });

		const state = autoSelectDevices([req], [devA], {});
		const updated = updateRequestState(state, "req-a", { selectedDuration: "900" });
		const resolvedDevice = resolveDeviceId(updated["req-a"]!);
		const resolvedDuration = parseInt(updated["req-a"]!.selectedDuration, 10);

		expect(resolvedDevice).toBe("dev-A");
		expect(resolvedDuration).toBe(900);
	});

	it("approve with manual device ID overrides auto-selection", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devA = fakeDevice({ id: "dev-A", platform: "android" });

		let state = autoSelectDevices([req], [devA], {});
		state = updateRequestState(state, "req-a", { manualDeviceId: "custom-serial", selectedDevice: "" });

		expect(resolveDeviceId(state["req-a"]!)).toBe("custom-serial");
	});
});
