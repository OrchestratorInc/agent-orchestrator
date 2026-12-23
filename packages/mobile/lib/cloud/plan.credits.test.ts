import { describe, expect, it } from "vitest";
import { canContinueOnCredits, canManageCredits, cloudCredits, cloudPlanBlock, CREDITS_DESKTOP_NOTE, creditsLabel, creditsRequiredMessage, planLimitReached, planRefusalTitle, runsOnCredits } from "./plan";
import type { CloudBillingSummary, CloudCredits } from "./types";

const NOW = Date.parse("2026-12-19T10:00:00Z");
const inMinutes = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

const limits = { plan: "pro", maxActiveSandboxes: 10, maxRunningSandboxes: 3, orchestratorSlots: 1, windowHours: 5, windowSessionHours: 5, weeklySessionHours: 40, manualResetsPerMonth: 2 };
const usage = {
	windowUsedMinutes: 84, windowLimitMinutes: 300, windowHours: 5, windowResetsAt: inMinutes(130),
	weeklyUsedMinutes: 720, weeklyLimitMinutes: 2400, weeklyResetsAt: inMinutes(3 * 24 * 60),
	manualResetsAllowed: 2, manualResetsUsed: 0,
	activeOrchestrators: 1, activeWorkers: 3, runningOrchestrators: 1, runningWorkers: 1,
};
const credits: CloudCredits = { enabled: true, balance: 12.5, balanceMinutes: 750, pendingMinutes: 0, overflowEnabled: false, low: false };
const paid: CloudBillingSummary = { enabled: true, billingMode: "self_serve", plan: "pro", subscriptionStatus: "active", entitled: true, limits, usage, credits };
const windowSpent: CloudBillingSummary = { ...paid, usage: { ...usage, windowUsedMinutes: 300 } };
const weekSpent: CloudBillingSummary = { ...paid, usage: { ...usage, weeklyUsedMinutes: 2400 } };
const withCredits = (summary: CloudBillingSummary, patch: Partial<CloudCredits>): CloudBillingSummary => ({ ...summary, credits: { ...credits, ...patch } });

describe("cloudCredits", () => {
	it("reads the organization's credits when the control plane meters them", () => {
		expect(cloudCredits(paid)).toEqual(credits);
		expect(cloudCredits({ ...paid, credits: { ...credits, nextExpiry: "2027-01-01T00:00:00Z", nextExpiryMinutes: 120 } })).toMatchObject({ nextExpiry: "2027-01-01T00:00:00Z", nextExpiryMinutes: 120 });
	});

	it("is nothing without credits, with credits off, or with a malformed field, so a wrong balance never shows", () => {
		expect(cloudCredits({ ...paid, credits: undefined })).toBeUndefined();
		expect(cloudCredits(withCredits(paid, { enabled: false }))).toBeUndefined();
		expect(cloudCredits({ ...paid, credits: { ...credits, balanceMinutes: "750" } as unknown as CloudCredits })).toBeUndefined();
		expect(cloudCredits({ ...paid, credits: { ...credits, overflowEnabled: undefined } as unknown as CloudCredits })).toBeUndefined();
		expect(cloudCredits(undefined)).toBeUndefined();
	});
});

describe("running on credits", () => {
	it("runs on credits only when turned on with credits left", () => {
		expect(runsOnCredits(withCredits(paid, { overflowEnabled: true }))).toBe(true);
		expect(runsOnCredits(paid)).toBe(false);
		expect(runsOnCredits(withCredits(paid, { overflowEnabled: true, balance: 0, balanceMinutes: 0 }))).toBe(false);
		expect(runsOnCredits(withCredits(paid, { overflowEnabled: true, balance: -1, balanceMinutes: -60 }))).toBe(false);
	});

	it("offers Continue on credits to a plan with credits that hasn't turned it on, never to Free", () => {
		expect(canContinueOnCredits(paid)).toBe(true);
		expect(canContinueOnCredits(withCredits(paid, { overflowEnabled: true }))).toBe(false);
		expect(canContinueOnCredits(withCredits(paid, { balance: 0, balanceMinutes: 0 }))).toBe(false);
		expect(canContinueOnCredits({ ...paid, entitled: false })).toBe(false);
		expect(canContinueOnCredits({ ...paid, billingMode: "contract" })).toBe(false);
	});

	it("lets owners and admins change it, and leaves an unknown role to the control plane", () => {
		expect(canManageCredits("owner")).toBe(true);
		expect(canManageCredits("Admin")).toBe(true);
		expect(canManageCredits(undefined)).toBe(true);
		expect(canManageCredits("")).toBe(true);
		expect(canManageCredits("member")).toBe(false);
	});
});

describe("cloudPlanBlock with credits", () => {
	it("starts a task past a spent window or week while the organization runs on credits", () => {
		expect(cloudPlanBlock(withCredits(windowSpent, { overflowEnabled: true }), NOW)).toBeUndefined();
		expect(cloudPlanBlock(withCredits(weekSpent, { overflowEnabled: true }), NOW)).toBeUndefined();
	});

	it("still blocks a spent window with credits off, and says credits could carry it", () => {
		expect(cloudPlanBlock(windowSpent, NOW)).toEqual({
			reason: "window", message: "You've used your plan's 5 session hours for now. Resets in 2 h 10 m.", continueOnCredits: true,
		});
		expect(cloudPlanBlock(weekSpent, NOW)).toMatchObject({ reason: "week", continueOnCredits: true });
	});

	it("says the credits are used up when they're on with nothing left, without a call to buy", () => {
		const block = cloudPlanBlock(withCredits(windowSpent, { overflowEnabled: true, balance: 0, balanceMinutes: 0 }), NOW);
		expect(block).toEqual({ reason: "window", message: `You've used your plan's 5 session hours for now. Resets in 2 h 10 m. Your usage credits are used up. ${CREDITS_DESKTOP_NOTE}` });
		expect(block?.message).not.toMatch(/top up|buy/i);
	});

	it("blocks as before without credits, and never offers credits on Free", () => {
		expect(cloudPlanBlock({ ...windowSpent, credits: undefined }, NOW)).toEqual({ reason: "window", message: "You've used your plan's 5 session hours for now. Resets in 2 h 10 m." });
		expect(cloudPlanBlock({ ...paid, entitled: false, plan: "free" }, NOW)).toMatchObject({ reason: "plan" });
		expect(cloudPlanBlock({ ...paid, entitled: false, plan: "free" }, NOW)).not.toHaveProperty("continueOnCredits");
	});

	it("blocks nothing while the plan's hours last, credits or not", () => {
		expect(cloudPlanBlock(paid, NOW)).toBeUndefined();
	});
});

describe("planLimitReached", () => {
	it("names the spent limit, the window first, and nothing once its reset has passed", () => {
		expect(planLimitReached(paid, NOW)).toBeUndefined();
		expect(planLimitReached(windowSpent, NOW)).toBe("window");
		expect(planLimitReached({ ...paid, usage: { ...usage, windowUsedMinutes: 300, weeklyUsedMinutes: 2400 } }, NOW)).toBe("window");
		expect(planLimitReached(weekSpent, NOW)).toBe("week");
		expect(planLimitReached({ ...paid, usage: { ...usage, windowUsedMinutes: 300, windowResetsAt: inMinutes(-1) } }, NOW)).toBeUndefined();
	});
});

describe("credits copy", () => {
	it("counts credits with at most two decimals", () => {
		expect(creditsLabel(12.5)).toBe("12.5 credits");
		expect(creditsLabel(1)).toBe("1 credit");
		expect(creditsLabel(0)).toBe("0 credits");
		expect(creditsLabel(3.456)).toBe("3.46 credits");
		expect(creditsLabel(-1.5)).toBe("-1.5 credits");
	});

	it("words a CREDITS_REQUIRED refusal by what the credits were for, and never asks to top up", () => {
		expect(creditsRequiredMessage("overflow")).toBe(`Your plan's usage limit is reached, and your usage credits don't cover running past it. ${CREDITS_DESKTOP_NOTE}`);
		expect(creditsRequiredMessage("byoc")).toBe(`Your usage credits don't cover this session. ${CREDITS_DESKTOP_NOTE}`);
		expect(creditsRequiredMessage(undefined)).not.toMatch(/top up|buy/i);
		expect(planRefusalTitle("CREDITS_REQUIRED")).toBe("Not enough usage credits");
	});
});
