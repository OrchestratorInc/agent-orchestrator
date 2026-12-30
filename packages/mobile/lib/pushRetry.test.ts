import { describe, expect, it } from "vitest";
import { retryWhile } from "./pushRetry";
import { isPassingPushFailure, type PushRegisterResult } from "./pushStatus";

describe("retryWhile", () => {
	it("tries again after each delay, then keeps the last, until the result stands", async () => {
		const results = [false, false, false, false, true];
		const waits: number[] = [];
		const result = await retryWhile(async () => results.shift()!, (taken) => !taken, {
			cancelled: () => false,
			delays: [5, 15, 60],
			wait: async (ms) => { waits.push(ms); },
		});
		expect(result).toBe(true);
		expect(waits).toEqual([5, 15, 60, 60]);
	});

	it("stops when cancelled during a wait, without another attempt", async () => {
		let calls = 0;
		let cancelled = false;
		await retryWhile(async () => { calls++; return false; }, () => true, {
			cancelled: () => cancelled,
			delays: [5],
			wait: async () => { cancelled = true; },
		});
		expect(calls).toBe(1);
	});
});

describe("isPassingPushFailure", () => {
	it("retries a machine that could not be reached or failed, not one that refused the phone", () => {
		const failure = (reason: Extract<PushRegisterResult, { ok: false }>["reason"]): PushRegisterResult => ({ ok: false, reason });
		expect(isPassingPushFailure(failure("server-unreachable"))).toBe(true);
		expect(isPassingPushFailure(failure("server-error"))).toBe(true);
		expect(isPassingPushFailure(failure("server-rate-limited"))).toBe(true);
		expect(isPassingPushFailure(failure("server-auth"))).toBe(false);
		expect(isPassingPushFailure(failure("denied"))).toBe(false);
		expect(isPassingPushFailure(failure("not-configured"))).toBe(false);
		expect(isPassingPushFailure({ ok: true, token: "ExponentPushToken[x]" })).toBe(false);
	});
});
