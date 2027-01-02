// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@react-native-async-storage/async-storage", () => ({ default: { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() } }));
vi.mock("expo-secure-store", () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));
vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));

import { closeSessionDevice, getSessionDevices, pressSessionDeviceButton, setSessionDeviceQuality, withOpenedLease, type SessionDeviceLease } from "./api";
import type { ServerConfig } from "./config";

const cfg: ServerConfig = { host: "ao.test", httpPort: "3011", muxPort: "3011", secure: false, password: "secret12" };

const ios = { sessionId: "ao-1", provider: "local", reason: "r", device: { id: "UDID-1", name: "iPhone", platform: "ios", booted: true } };
const android = { ...ios, device: { id: "emulator-5554", name: "Pixel", platform: "android", booted: true } };

function response(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("a session's devices", () => {
	beforeEach(() => vi.stubGlobal("fetch", vi.fn()));
	afterEach(() => vi.unstubAllGlobals());

	it("reads every device the session holds", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ lease: android, leases: [ios, android] }));
		const held = await getSessionDevices(cfg, "ao-1");
		expect(held.lease?.device.platform).toBe("android");
		expect(held.leases.map((l) => l.device.platform)).toEqual(["ios", "android"]);
	});

	it("detects platform routing on a current daemon with only one lease", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ lease: ios, leases: [ios] }));
		expect(await getSessionDevices(cfg, "ao-1")).toEqual({ lease: ios, leases: [ios], platformAware: true });
	});

	it("reads a daemon from before two devices per session as holding its one", async () => {
		vi.mocked(fetch).mockResolvedValue(response({ lease: ios }));
		expect(await getSessionDevices(cfg, "ao-1")).toEqual({ lease: ios, leases: [ios], platformAware: false });
		vi.mocked(fetch).mockResolvedValue(response({ lease: null }));
		expect(await getSessionDevices(cfg, "ao-1")).toEqual({ lease: null, leases: [], platformAware: false });
	});

	it("names the platform only when asked to", async () => {
		vi.mocked(fetch).mockImplementation(async () => response({}));
		await closeSessionDevice(cfg, "ao-1", { shutdown: true });
		await closeSessionDevice(cfg, "ao-1", { platform: "android" });
		await pressSessionDeviceButton(cfg, "ao-1", "home");
		await pressSessionDeviceButton(cfg, "ao-1", "home", "ios");
		await setSessionDeviceQuality(cfg, "ao-1", "low");
		await setSessionDeviceQuality(cfg, "ao-1", "low", "android");
		const bodies = vi.mocked(fetch).mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
		expect(bodies).toEqual([
			{ shutdown: true },
			{ shutdown: false, platform: "android" },
			{ button: "home" },
			{ button: "home", platform: "ios" },
			{ quality: "low" },
			{ quality: "low", platform: "android" },
		]);
	});
});

describe("withOpenedLease", () => {
	const iosLease = ios as SessionDeviceLease;
	const androidLease = android as SessionDeviceLease;

	it("puts a woken device in place of its sleeping lease, keeping the newest last", () => {
		const asleep = { ...iosLease, suspended: true, device: { ...iosLease.device, booted: false } } as SessionDeviceLease;
		const next = withOpenedLease({ lease: androidLease, leases: [asleep, androidLease], platformAware: true }, iosLease);
		expect(next).toEqual({ lease: androidLease, leases: [iosLease, androidLease], platformAware: true });
	});

	it("adds a device of another platform as the newest", () => {
		expect(withOpenedLease({ lease: iosLease, leases: [iosLease], platformAware: true }, androidLease)).toEqual({ lease: androidLease, leases: [iosLease, androidLease], platformAware: true });
	});

	it("makes a device opened in place of an older one the newest", () => {
		const first = { ...iosLease, openedAt: "2026-12-03T10:00:00Z" };
		const second = { ...androidLease, openedAt: "2026-12-03T10:05:00Z" };
		const replaced = { ...iosLease, device: { ...iosLease.device, id: "UDID-2" }, openedAt: "2026-12-03T10:10:00Z" };
		expect(withOpenedLease({ lease: second, leases: [first, second], platformAware: true }, replaced)).toEqual({ lease: replaced, leases: [second, replaced], platformAware: true });
	});

	it("keeps a newer device of the platform over a late, older open", () => {
		const older = { ...iosLease, openedAt: "2026-12-03T10:00:00Z" };
		const android2 = { ...androidLease, openedAt: "2026-12-03T10:05:00Z" };
		const newer = { ...iosLease, device: { ...iosLease.device, id: "UDID-2" }, openedAt: "2026-12-03T10:10:00Z" };
		const held = { lease: newer, leases: [android2, newer], platformAware: true };
		expect(withOpenedLease(held, older)).toEqual(held);
	});

	it("starts from nothing when nothing was read yet", () => {
		expect(withOpenedLease(undefined, iosLease)).toEqual({ lease: iosLease, leases: [iosLease], platformAware: false });
	});
});
