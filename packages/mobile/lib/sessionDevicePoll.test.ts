import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEVICE_SUPPORT_CHECK_MS, LEASE_FAILED_MS, LEASE_HELD_MS, LEASE_IDLE_MS, deviceSupportOn, rememberLease, rememberedLease, startSessionDevicePoll } from "./sessionDevicePoll";

describe("deviceSupportOn", () => {
	it("needs Developer mode on the desktop, the opt-in and a started provider", () => {
		expect(deviceSupportOn({ available: true, enabled: true, state: "ready" })).toBe(true);
		expect(deviceSupportOn({ available: true, enabled: true, state: "installing" })).toBe(true);
		expect(deviceSupportOn({ available: false, enabled: true, state: "ready" })).toBe(false);
		// A daemon from before the Developer mode gate does not say.
		expect(deviceSupportOn({ enabled: true, state: "ready" })).toBe(false);
		expect(deviceSupportOn({ available: true, enabled: false, state: "off" })).toBe(false);
		expect(deviceSupportOn({ available: true, enabled: true, state: "off" })).toBe(false);
	});
});

describe("startSessionDevicePoll", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	const settle = () => vi.advanceTimersByTimeAsync(0);

	it("reads no lease once device support is off, and checks support rarely", async () => {
		const supportOn = vi.fn(async () => false);
		const lease = vi.fn(async () => "lease");
		const seen: unknown[] = [];
		const stop = startSessionDevicePoll({ supportOn, lease }, (next) => seen.push(next), () => Date.now());
		await settle();
		await vi.advanceTimersByTimeAsync(DEVICE_SUPPORT_CHECK_MS - 1);
		expect(supportOn).toHaveBeenCalledTimes(1);
		// Only the first read, made before support was known; what it said is ignored.
		expect(lease).toHaveBeenCalledTimes(1);
		expect(seen).toEqual([null]);
		await vi.advanceTimersByTimeAsync(1);
		expect(supportOn).toHaveBeenCalledTimes(2);
		expect(lease).toHaveBeenCalledTimes(1);
		stop();
	});

	it("reads the lease alongside the support check, not after it", async () => {
		let answer: (on: boolean) => void = () => {};
		const supportOn = vi.fn(() => new Promise<boolean>((resolve) => { answer = resolve; }));
		const lease = vi.fn(async () => "lease");
		const seen: unknown[] = [];
		const stop = startSessionDevicePoll({ supportOn, lease }, (next) => seen.push(next), () => Date.now());
		await settle();
		expect(lease).toHaveBeenCalledTimes(1);
		expect(seen).toEqual([]);
		answer(true);
		await settle();
		expect(seen).toEqual(["lease"]);
		expect(lease).toHaveBeenCalledTimes(1);
		stop();
	});

	it("reads the lease right after support comes back on", async () => {
		let on = false;
		const lease = vi.fn(async () => "lease");
		const seen: unknown[] = [];
		const stop = startSessionDevicePoll({ supportOn: async () => on, lease }, (next) => seen.push(next), () => Date.now());
		await settle();
		on = true;
		await vi.advanceTimersByTimeAsync(DEVICE_SUPPORT_CHECK_MS);
		expect(lease).toHaveBeenCalledTimes(2);
		expect(seen).toEqual([null, "lease"]);
		stop();
	});

	it("reports a failed lease read alongside the check as a failure", async () => {
		const lease = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue("lease");
		const seen: unknown[] = [];
		const stop = startSessionDevicePoll({ supportOn: async () => true, lease }, (next) => seen.push(next), () => Date.now());
		await settle();
		expect(seen).toEqual([]);
		await vi.advanceTimersByTimeAsync(LEASE_FAILED_MS);
		expect(seen).toEqual(["lease"]);
		stop();
	});

	it("polls quickly while a device is held and slowly while none is", async () => {
		let held: string | null = "lease";
		const lease = vi.fn(async () => held);
		const stop = startSessionDevicePoll({ supportOn: async () => true, lease }, () => {}, () => Date.now());
		await settle();
		expect(lease).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(LEASE_HELD_MS);
		expect(lease).toHaveBeenCalledTimes(2);
		held = null;
		await vi.advanceTimersByTimeAsync(LEASE_HELD_MS);
		expect(lease).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(LEASE_IDLE_MS - 1);
		expect(lease).toHaveBeenCalledTimes(3);
		await vi.advanceTimersByTimeAsync(1);
		expect(lease).toHaveBeenCalledTimes(4);
		stop();
	});

	it("backs off after a failure and never overlaps reads", async () => {
		let release: () => void = () => {};
		const lease = vi.fn()
			.mockImplementationOnce(() => new Promise<string>((resolve) => { release = () => resolve("lease"); }))
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValue("lease");
		const stop = startSessionDevicePoll({ supportOn: async () => true, lease }, () => {}, () => Date.now());
		await vi.advanceTimersByTimeAsync(LEASE_HELD_MS * 5);
		expect(lease).toHaveBeenCalledTimes(1); // the slow read is still out
		release();
		await vi.advanceTimersByTimeAsync(LEASE_HELD_MS);
		expect(lease).toHaveBeenCalledTimes(2); // fails
		await vi.advanceTimersByTimeAsync(LEASE_FAILED_MS - 1);
		expect(lease).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(1);
		expect(lease).toHaveBeenCalledTimes(3);
		stop();
	});

	it("reports nothing once stopped", async () => {
		let release: () => void = () => {};
		const onLease = vi.fn();
		const stop = startSessionDevicePoll({ supportOn: async () => true, lease: () => new Promise<string>((resolve) => { release = () => resolve("lease"); }) }, onLease, () => Date.now());
		await settle();
		stop();
		release();
		await settle();
		expect(onLease).not.toHaveBeenCalled();
	});
});

describe("rememberedLease", () => {
	it("remembers each session's last lease and forgets a released one", () => {
		expect(rememberedLease("h\na")).toBeNull();
		rememberLease("h\na", "lease-a");
		rememberLease("h\nb", "lease-b");
		expect(rememberedLease("h\na")).toBe("lease-a");
		expect(rememberedLease("other\na")).toBeNull();
		rememberLease("h\na", null);
		expect(rememberedLease("h\na")).toBeNull();
		expect(rememberedLease("h\nb")).toBe("lease-b");
	});

	it("forgets the oldest sessions beyond its limit", () => {
		for (let i = 0; i < 101; i += 1) rememberLease(`cap\n${i}`, i);
		expect(rememberedLease("cap\n0")).toBeNull();
		expect(rememberedLease("cap\n100")).toBe(100);
	});
});
