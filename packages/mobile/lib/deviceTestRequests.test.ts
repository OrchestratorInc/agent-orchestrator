import { describe, expect, it, vi, beforeEach } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({
	default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() },
}));
vi.mock("expo-secure-store", () => ({
	getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn(),
}));

let fetchCalls: { url: string; init?: RequestInit }[] = [];
let fetchResponses: { status: number; body: unknown }[] = [];

vi.mock("./request", () => ({
	request: async (url: string, init: RequestInit & { timeoutMs?: number }, handler: (resp: Response) => Promise<unknown>) => {
		fetchCalls.push({ url, init });
		const next = fetchResponses.shift() ?? { status: 200, body: {} };
		const fakeResp = {
			ok: next.status >= 200 && next.status < 300,
			status: next.status,
			json: async () => next.body,
		} as unknown as Response;
		return handler(fakeResp);
	},
}));

vi.mock("./account", () => ({
	getAccountAccessToken: vi.fn().mockResolvedValue("tok-123"),
}));

import { listHostDeviceTestRequests, decideDeviceTestRequest, type DeviceTestRequest } from "./deviceTestRequests";

const fakeRequest = (overrides?: Partial<DeviceTestRequest>): DeviceTestRequest => ({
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
});

beforeEach(() => {
	fetchCalls = [];
	fetchResponses = [];
});

describe("listHostDeviceTestRequests", () => {
	it("fetches the right URL and returns requests", async () => {
		const android = fakeRequest({ id: "req-android", platform: "android" });
		const ios = fakeRequest({ id: "req-ios", platform: "ios" });
		fetchResponses.push({ status: 200, body: { requests: [android, ios] } });

		const result = await listHostDeviceTestRequests("host-mac-1");
		expect(result).toHaveLength(2);
		expect(result[0].id).toBe("req-android");
		expect(result[1].id).toBe("req-ios");
		expect(fetchCalls[0].url).toContain("/me/hosts/host-mac-1/device-test-requests");
	});

	it("throws on HTTP error", async () => {
		fetchResponses.push({ status: 500, body: {} });
		await expect(listHostDeviceTestRequests("host-1")).rejects.toThrow("Failed to load");
	});

	it("returns empty array when token is missing", async () => {
		const { getAccountAccessToken } = await import("./account");
		(getAccountAccessToken as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
		const result = await listHostDeviceTestRequests("host-1");
		expect(result).toEqual([]);
	});
});

describe("decideDeviceTestRequest", () => {
	it("sends approve with device and duration", async () => {
		const approved = fakeRequest({ status: "approved", deviceId: "emulator-5554", durationSeconds: 300 });
		fetchResponses.push({ status: 200, body: { request: approved } });

		const result = await decideDeviceTestRequest("host-1", "req-1", "approve", {
			deviceId: "emulator-5554",
			durationSeconds: 300,
		});
		expect(result).not.toBeNull();
		expect(result!.status).toBe("approved");
		expect(result!.deviceId).toBe("emulator-5554");

		const sentBody = JSON.parse(fetchCalls[0].init!.body as string);
		expect(sentBody).toEqual({
			action: "approve",
			deviceId: "emulator-5554",
			durationSeconds: 300,
		});
		expect(fetchCalls[0].init!.method).toBe("PATCH");
	});

	it("sends deny without device or duration", async () => {
		const denied = fakeRequest({ status: "denied" });
		fetchResponses.push({ status: 200, body: { request: denied } });

		const result = await decideDeviceTestRequest("host-1", "req-1", "deny");
		expect(result).not.toBeNull();
		expect(result!.status).toBe("denied");

		const sentBody = JSON.parse(fetchCalls[0].init!.body as string);
		expect(sentBody).toEqual({ action: "deny" });
	});

	it("sends revoke for running request", async () => {
		const revoked = fakeRequest({ status: "revoked", cancelState: "stopping" });
		fetchResponses.push({ status: 200, body: { request: revoked } });

		const result = await decideDeviceTestRequest("host-1", "req-1", "revoke");
		expect(result).not.toBeNull();
		expect(result!.cancelState).toBe("stopping");
	});

	it("throws on HTTP error", async () => {
		fetchResponses.push({ status: 409, body: {} });
		await expect(decideDeviceTestRequest("host-1", "req-1", "approve", {
			deviceId: "d1",
			durationSeconds: 300,
		})).rejects.toThrow("Could not approve");
	});

	it("returns null when token is missing", async () => {
		const { getAccountAccessToken } = await import("./account");
		(getAccountAccessToken as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
		const result = await decideDeviceTestRequest("host-1", "req-1", "approve", {
			deviceId: "d1",
		});
		expect(result).toBeNull();
	});
});

describe("simultaneous Android and iOS requests", () => {
	it("lists both platforms from the same host", async () => {
		const android = fakeRequest({ id: "req-a", platform: "android", testPlan: "com.android/runner" });
		const ios = fakeRequest({ id: "req-i", platform: "ios", testPlan: "com.ios.UITests" });
		fetchResponses.push({ status: 200, body: { requests: [android, ios] } });

		const result = await listHostDeviceTestRequests("host-1");
		expect(result).toHaveLength(2);
		const platforms = result.map((r) => r.platform);
		expect(platforms).toContain("android");
		expect(platforms).toContain("ios");
	});

	it("approves each with per-request device selection", async () => {
		fetchResponses.push({ status: 200, body: { request: fakeRequest({ status: "approved", deviceId: "emulator-5554" }) } });
		fetchResponses.push({ status: 200, body: { request: fakeRequest({ status: "approved", platform: "ios", deviceId: "UDID-1" }) } });

		const r1 = await decideDeviceTestRequest("host-1", "req-a", "approve", { deviceId: "emulator-5554", durationSeconds: 300 });
		const r2 = await decideDeviceTestRequest("host-1", "req-i", "approve", { deviceId: "UDID-1", durationSeconds: 300 });

		expect(r1!.deviceId).toBe("emulator-5554");
		expect(r2!.deviceId).toBe("UDID-1");

		expect(JSON.parse(fetchCalls[0].init!.body as string).deviceId).toBe("emulator-5554");
		expect(JSON.parse(fetchCalls[1].init!.body as string).deviceId).toBe("UDID-1");
	});
});

describe("retry stop on revoked request", () => {
	it("can revoke again when cancel state is unknown", async () => {
		fetchResponses.push({ status: 200, body: { request: fakeRequest({ status: "revoked", cancelState: "unknown" }) } });
		const r1 = await decideDeviceTestRequest("host-1", "req-1", "revoke");
		expect(r1!.cancelState).toBe("unknown");

		fetchResponses.push({ status: 200, body: { request: fakeRequest({ status: "revoked", cancelState: "confirmed" }) } });
		const r2 = await decideDeviceTestRequest("host-1", "req-1", "revoke");
		expect(r2!.cancelState).toBe("confirmed");
	});
});
