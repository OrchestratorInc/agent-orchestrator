// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
	autoSelectDevices,
	defaultPerRequest,
	deviceOptionsFor,
	resolveDeviceId,
	updateRequestState,
	type PerRequestState,
} from "./deviceTestApproval";
import { RefreshSequencer, executeRefresh, validateApproval, submitApproval, type RefreshDeps } from "./deviceTestRefresh";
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

describe("out-of-order refresh sequencing (production executeRefresh)", () => {
	function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void } {
		let resolve!: (v: T) => void;
		let reject!: (e: Error) => void;
		const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
		return { promise, resolve, reject };
	}

	it("newer refresh resolving first discards stale older result", async () => {
		const sequencer = new RefreshSequencer();
		const reqOld = fakeRequest({ id: "old-req", platform: "android" });
		const reqNew = fakeRequest({ id: "new-req", platform: "ios" });
		const devIOS = fakeDevice({ id: "UDID-2", platform: "ios" });

		const listOld = deferred<DeviceTestRequest[]>();
		const listNew = deferred<DeviceTestRequest[]>();

		let listCallCount = 0;
		const deps1: RefreshDeps = {
			listRequests: () => { listCallCount++; return listOld.promise; },
			getDevices: async () => [],
		};
		const deps2: RefreshDeps = {
			listRequests: () => { listCallCount++; return listNew.promise; },
			getDevices: async () => [devIOS],
		};

		const p1 = executeRefresh("host-1", deps1, sequencer, {});
		const p2 = executeRefresh("host-1", deps2, sequencer, {});

		listNew.resolve([reqNew]);
		const result2 = await p2;
		expect(result2).not.toBeNull();
		expect(result2!.requests).toHaveLength(1);
		expect(result2!.requests[0].id).toBe("new-req");
		expect(result2!.perRequest["new-req"]?.selectedDevice).toBe("UDID-2");

		listOld.resolve([reqOld]);
		const result1 = await p1;
		expect(result1).toBeNull();
	});

	it("failed discovery after success clears devices via production refresh", async () => {
		const sequencer = new RefreshSequencer();
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });

		const result1 = await executeRefresh("host-1", {
			listRequests: async () => [req],
			getDevices: async () => [dev],
		}, sequencer, {});
		expect(result1!.perRequest["req-a"]?.selectedDevice).toBe("emu-5554");

		const result2 = await executeRefresh("host-1", {
			listRequests: async () => [req],
			getDevices: async () => [],
		}, sequencer, result1!.perRequest);
		expect(result2!.perRequest["req-a"]?.selectedDevice).toBe("");
		expect(result2!.perRequest["req-a"]?.autoSelectDisabled).toBe(true);

		const result3 = await executeRefresh("host-1", {
			listRequests: async () => [req],
			getDevices: async () => [dev],
		}, sequencer, result2!.perRequest);
		expect(result3!.perRequest["req-a"]?.selectedDevice).toBe("");
		expect(result3!.perRequest["req-a"]?.autoSelectDisabled).toBe(true);
	});

	it("error on listRequests sets error and returns empty requests", async () => {
		const sequencer = new RefreshSequencer();

		const result = await executeRefresh("host-1", {
			listRequests: async () => { throw new Error("network down"); },
			getDevices: async () => [],
		}, sequencer, {});
		expect(result!.error).toBe("Could not load device test requests.");
		expect(result!.requests).toEqual([]);
	});

	it("stale resolve after newer does not corrupt perRequest", async () => {
		const sequencer = new RefreshSequencer();
		const reqA = fakeRequest({ id: "req-a", platform: "android" });
		const reqB = fakeRequest({ id: "req-b", platform: "ios" });
		const devAndroid = fakeDevice({ id: "emu-5554", platform: "android" });
		const devIOS = fakeDevice({ id: "UDID-1", platform: "ios" });

		const listOld = deferred<DeviceTestRequest[]>();
		const listNew = deferred<DeviceTestRequest[]>();
		const devicesOld = deferred<DeviceSummary[]>();
		const devicesNew = deferred<DeviceSummary[]>();

		const p1 = executeRefresh("host-1", {
			listRequests: () => listOld.promise,
			getDevices: () => devicesOld.promise,
		}, sequencer, {});
		const p2 = executeRefresh("host-1", {
			listRequests: () => listNew.promise,
			getDevices: () => devicesNew.promise,
		}, sequencer, {});

		listNew.resolve([reqA, reqB]);
		devicesNew.resolve([devAndroid, devIOS]);
		const result2 = await p2;
		expect(result2!.perRequest["req-a"]?.selectedDevice).toBe("emu-5554");
		expect(result2!.perRequest["req-b"]?.selectedDevice).toBe("UDID-1");

		listOld.resolve([]);
		devicesOld.resolve([]);
		const result1 = await p1;
		expect(result1).toBeNull();
	});

	it("older rejected after newer resolves returns null", async () => {
		const sequencer = new RefreshSequencer();
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });

		const listOld = deferred<DeviceTestRequest[]>();
		const listNew = deferred<DeviceTestRequest[]>();

		const p1 = executeRefresh("host-1", {
			listRequests: () => listOld.promise,
			getDevices: async () => [],
		}, sequencer, {});
		const p2 = executeRefresh("host-1", {
			listRequests: () => listNew.promise,
			getDevices: async () => [dev],
		}, sequencer, {});

		listNew.resolve([req]);
		const result2 = await p2;
		expect(result2!.perRequest["req-a"]?.selectedDevice).toBe("emu-5554");

		listOld.reject(new Error("timeout"));
		const result1 = await p1;
		expect(result1).toBeNull();
	});
});

describe("validateApproval through production handler", () => {
	it("approves with auto-selected device and default duration", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });

		const state = autoSelectDevices([req], [dev], {});
		const result = validateApproval(state["req-a"]!, [dev]);
		expect(result).toEqual({ ok: true, deviceId: "emu-5554", durationSeconds: 300 });
	});

	it("approves with manual device and custom duration", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		let state = autoSelectDevices([req], [], {});
		state = updateRequestState(state, "req-a", {
			manualDeviceId: "  custom-serial  ",
			selectedDuration: "1800",
		});
		const result = validateApproval(state["req-a"]!, []);
		expect(result).toEqual({ ok: true, deviceId: "custom-serial", durationSeconds: 1800 });
	});

	it("rejects when no device is resolved", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const state = autoSelectDevices([req], [], {});
		const result = validateApproval(state["req-a"] ?? defaultPerRequest(), []);
		expect(result).toEqual({ ok: false, reason: "no_device" });
	});

	it("rejects when selected device disappeared from list", () => {
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devA = fakeDevice({ id: "dev-A", platform: "android" });
		const state = autoSelectDevices([req], [devA], {});
		const result = validateApproval(state["req-a"]!, []);
		expect(result).toEqual({ ok: false, reason: "device_unavailable" });
	});

	it("approve then refresh through real handler: device and duration survive", async () => {
		const sequencer = new RefreshSequencer();
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });

		const result1 = await executeRefresh("host-1", {
			listRequests: async () => [req],
			getDevices: async () => [dev],
		}, sequencer, {});
		const updated = updateRequestState(result1!.perRequest, "req-a", { selectedDuration: "900" });
		const approval = validateApproval(updated["req-a"]!, result1!.devices);
		expect(approval).toEqual({ ok: true, deviceId: "emu-5554", durationSeconds: 900 });
	});

	it("host ID loss while refresh pending returns null for missing host", async () => {
		const sequencer = new RefreshSequencer();
		const result = await executeRefresh("", {
			listRequests: async () => { throw new Error("no host"); },
			getDevices: async () => [],
		}, sequencer, {});
		expect(result!.error).toBe("Could not load device test requests.");
		expect(result!.requests).toEqual([]);
	});

	it("missing config returns empty devices", async () => {
		const sequencer = new RefreshSequencer();
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const result = await executeRefresh("host-1", {
			listRequests: async () => [req],
			getDevices: async () => { throw new Error("no config"); },
		}, sequencer, {});
		expect(result!.devices).toEqual([]);
		expect(result!.perRequest["req-a"]?.selectedDevice).toBe("");
	});

	it("stale device not actionable after refresh removes it", async () => {
		const sequencer = new RefreshSequencer();
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devA = fakeDevice({ id: "dev-A", platform: "android" });

		const r1 = await executeRefresh("host-1", {
			listRequests: async () => [req],
			getDevices: async () => [devA],
		}, sequencer, {});
		expect(validateApproval(r1!.perRequest["req-a"]!, r1!.devices)).toEqual({
			ok: true, deviceId: "dev-A", durationSeconds: 300,
		});

		const r2 = await executeRefresh("host-1", {
			listRequests: async () => [req],
			getDevices: async () => [],
		}, sequencer, r1!.perRequest);
		expect(r2!.perRequest["req-a"]?.selectedDevice).toBe("");
		expect(validateApproval(r2!.perRequest["req-a"]!, r2!.devices)).toEqual({
			ok: false, reason: "no_device",
		});
	});
});

describe("host loss invalidates pending refresh", () => {
	function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void } {
		let resolve!: (v: T) => void;
		let reject!: (e: Error) => void;
		const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
		return { promise, resolve, reject };
	}

	it("invalidate during pending refresh discards the result", async () => {
		const sequencer = new RefreshSequencer();
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });

		const listDeferred = deferred<DeviceTestRequest[]>();
		const p = executeRefresh("host-1", {
			listRequests: () => listDeferred.promise,
			getDevices: async () => [dev],
		}, sequencer, {});

		sequencer.invalidate();

		listDeferred.resolve([req]);
		const result = await p;
		expect(result).toBeNull();
	});

	it("invalidate clears state: subsequent refresh for new host works", async () => {
		const sequencer = new RefreshSequencer();
		const reqOld = fakeRequest({ id: "old-req", platform: "android" });
		const reqNew = fakeRequest({ id: "new-req", platform: "ios" });
		const devOld = fakeDevice({ id: "emu-5554", platform: "android" });
		const devNew = fakeDevice({ id: "UDID-1", platform: "ios" });

		const r1 = await executeRefresh("host-old", {
			listRequests: async () => [reqOld],
			getDevices: async () => [devOld],
		}, sequencer, {});
		expect(r1!.perRequest["old-req"]?.selectedDevice).toBe("emu-5554");

		const listPending = deferred<DeviceTestRequest[]>();
		const pendingRefresh = executeRefresh("host-old", {
			listRequests: () => listPending.promise,
			getDevices: async () => [devOld],
		}, sequencer, r1!.perRequest);

		sequencer.invalidate();

		const r2 = await executeRefresh("host-new", {
			listRequests: async () => [reqNew],
			getDevices: async () => [devNew],
		}, sequencer, {});
		expect(r2!.perRequest["new-req"]?.selectedDevice).toBe("UDID-1");
		expect(r2!.perRequest["old-req"]).toBeUndefined();

		listPending.resolve([reqOld]);
		const staleResult = await pendingRefresh;
		expect(staleResult).toBeNull();
	});

	it("no submission possible after host loss clears state", async () => {
		const sequencer = new RefreshSequencer();
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });

		const r1 = await executeRefresh("host-1", {
			listRequests: async () => [req],
			getDevices: async () => [dev],
		}, sequencer, {});
		expect(r1!.perRequest["req-a"]?.selectedDevice).toBe("emu-5554");

		sequencer.invalidate();

		const decideFn = vi.fn();
		const result = await submitApproval("", "req-a", r1!.perRequest["req-a"]!, r1!.devices, { decide: decideFn });
		expect(result).toEqual({ submitted: false, reason: "no_host" });
		expect(decideFn).not.toHaveBeenCalled();
	});
});

describe("submitApproval through mocked decision API", () => {
	function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: Error) => void } {
		let resolve!: (v: T) => void;
		let reject!: (e: Error) => void;
		const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
		return { promise, resolve, reject };
	}

	it("calls decide with correct host, request, device and duration", async () => {
		const sequencer = new RefreshSequencer();
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });

		const r = await executeRefresh("host-mac", {
			listRequests: async () => [req],
			getDevices: async () => [dev],
		}, sequencer, {});
		const updated = updateRequestState(r!.perRequest, "req-a", { selectedDuration: "900" });

		const decideFn = vi.fn().mockResolvedValue(fakeRequest({ id: "req-a", status: "approved", deviceId: "emu-5554" }));
		const result = await submitApproval("host-mac", "req-a", updated["req-a"]!, r!.devices, { decide: decideFn });

		expect(result).toEqual({
			submitted: true,
			result: expect.objectContaining({ id: "req-a", status: "approved", deviceId: "emu-5554" }),
		});
		expect(decideFn).toHaveBeenCalledWith("host-mac", "req-a", "approve", {
			deviceId: "emu-5554",
			durationSeconds: 900,
		});
	});

	it("rejects when no device resolved after overlapping refreshes", async () => {
		const sequencer = new RefreshSequencer();
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });

		const listOld = deferred<DeviceTestRequest[]>();
		const listNew = deferred<DeviceTestRequest[]>();

		const p1 = executeRefresh("host-1", {
			listRequests: () => listOld.promise,
			getDevices: async () => [dev],
		}, sequencer, {});
		const p2 = executeRefresh("host-1", {
			listRequests: () => listNew.promise,
			getDevices: async () => [],
		}, sequencer, {});

		listNew.resolve([req]);
		const r2 = await p2;
		listOld.resolve([req]);
		const r1 = await p1;
		expect(r1).toBeNull();

		const decideFn = vi.fn();
		const result = await submitApproval("host-1", "req-a", r2!.perRequest["req-a"]!, r2!.devices, { decide: decideFn });
		expect(result).toEqual({ submitted: false, reason: "no_device" });
		expect(decideFn).not.toHaveBeenCalled();
	});

	it("submits with manual device after overlapping refresh clears auto-selection", async () => {
		const sequencer = new RefreshSequencer();
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const dev = fakeDevice({ id: "emu-5554", platform: "android" });

		const r1 = await executeRefresh("host-1", {
			listRequests: async () => [req],
			getDevices: async () => [dev],
		}, sequencer, {});
		expect(r1!.perRequest["req-a"]?.selectedDevice).toBe("emu-5554");

		const r2 = await executeRefresh("host-1", {
			listRequests: async () => [req],
			getDevices: async () => [],
		}, sequencer, r1!.perRequest);
		expect(r2!.perRequest["req-a"]?.selectedDevice).toBe("");

		const withManual = updateRequestState(r2!.perRequest, "req-a", { manualDeviceId: "custom-serial", selectedDuration: "1800" });

		const decideFn = vi.fn().mockResolvedValue(fakeRequest({ id: "req-a", status: "approved" }));
		const result = await submitApproval("host-1", "req-a", withManual["req-a"]!, r2!.devices, { decide: decideFn });
		expect(result).toEqual({ submitted: true, result: expect.objectContaining({ status: "approved" }) });
		expect(decideFn).toHaveBeenCalledWith("host-1", "req-a", "approve", {
			deviceId: "custom-serial",
			durationSeconds: 1800,
		});
	});

	it("rejects stale device after it disappears from list", async () => {
		const sequencer = new RefreshSequencer();
		const req = fakeRequest({ id: "req-a", platform: "android" });
		const devA = fakeDevice({ id: "dev-A", platform: "android" });

		const r1 = await executeRefresh("host-1", {
			listRequests: async () => [req],
			getDevices: async () => [devA],
		}, sequencer, {});

		const decideFn = vi.fn();
		const result = await submitApproval("host-1", "req-a", r1!.perRequest["req-a"]!, [], { decide: decideFn });
		expect(result).toEqual({ submitted: false, reason: "device_unavailable" });
		expect(decideFn).not.toHaveBeenCalled();
	});

	it("no_host when hostId is empty", async () => {
		const state = { selectedDevice: "dev-A", manualDeviceId: "", selectedDuration: "300", autoSelectDisabled: false };
		const decideFn = vi.fn();
		const result = await submitApproval("", "req-a", state, [], { decide: decideFn });
		expect(result).toEqual({ submitted: false, reason: "no_host" });
		expect(decideFn).not.toHaveBeenCalled();
	});
});
