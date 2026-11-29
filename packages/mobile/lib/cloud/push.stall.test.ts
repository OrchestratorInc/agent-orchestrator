import { afterEach, beforeEach, expect, it, vi } from "vitest";

// The Expo push token comes from FCM/APNs and Expo's push service, neither of
// which answers to our timeouts. Sign-out waits for a registration still out,
// so one that never ended used to keep Settings' Sign out spinning forever.

const fixtures = vi.hoisted(() => ({ token: undefined as unknown as () => Promise<string | null> }));
vi.mock("react-native", () => ({ Platform: { OS: "android" } }));
vi.mock("expo-device", () => ({ deviceName: "Pixel" }));
vi.mock("../installId", () => ({ getInstallId: async () => "install-1" }));
vi.mock("../push", () => ({ expoPushToken: () => fixtures.token() }));

import { registerCloudPush } from "./push";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it("gives up on a push token that never arrives", async () => {
	fixtures.token = () => new Promise(() => {});
	const putPushDevice = vi.fn(async () => {});
	let result: unknown = "pending";
	void registerCloudPush({ putPushDevice }, { ask: false }).then((value) => { result = value; });
	await vi.advanceTimersByTimeAsync(60_000);
	expect(result).toEqual({ ok: false, reason: "unavailable" });
	expect(putPushDevice).not.toHaveBeenCalled();
});

it("registers a token that arrives in time", async () => {
	fixtures.token = async () => "ExponentPushToken[x]";
	const putPushDevice = vi.fn(async () => {});
	await expect(registerCloudPush({ putPushDevice }, { ask: false })).resolves.toEqual({ ok: true });
	expect(putPushDevice).toHaveBeenCalledWith("install-1", { token: "ExponentPushToken[x]", platform: "android", deviceName: "Pixel" });
});
