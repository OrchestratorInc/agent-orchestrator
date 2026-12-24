import { describe, expect, it } from "vitest";
import type { CloudCpBillingSummary } from "./cloud-cp";
import { autoChoice, cloudFull, cloudRoom, fullFromRefusal, placeOf } from "./runs-on";

const limits = { plan: "pro", maxActiveSandboxes: 12, maxRunningSandboxes: 3, orchestratorSlots: 1, windowHours: 5, windowSessionHours: 10, weeklySessionHours: 40, manualResetsPerMonth: 0 };
const usage = { windowUsedMinutes: 0, windowLimitMinutes: 600, windowHours: 5, weeklyUsedMinutes: 0, weeklyLimitMinutes: 2400, manualResetsAllowed: 0, manualResetsUsed: 0, activeOrchestrators: 0, activeWorkers: 0, runningOrchestrators: 0, runningWorkers: 0 };
const plan = (over: object = {}) => ({ enabled: true, exempt: false, entitled: true, limits, usage, ...over }) as unknown as CloudCpBillingSummary;

describe("cloudFull", () => {
	it("follows the plan's own numbers, never a fixed count", () => {
		expect(cloudFull(plan({ usage: { ...usage, activeWorkers: 2, runningWorkers: 2 } }))).toBeUndefined();
		expect(cloudFull(plan({ usage: { ...usage, activeWorkers: 3, runningWorkers: 3 } }))).toBe("slots");
		expect(cloudFull(plan({ limits: { ...limits, maxRunningSandboxes: 30, maxActiveSandboxes: 40 }, usage: { ...usage, activeWorkers: 20, runningWorkers: 20 } }))).toBeUndefined();
	});
	it("tells no plan, a payment and used-up hours apart", () => {
		expect(cloudFull(plan({ entitled: false }))).toBe("plan");
		expect(cloudFull(plan({ entitled: false, subscriptionStatus: "past_due" }))).toBe("payment");
		expect(cloudFull(plan({ usage: { ...usage, weeklyUsedMinutes: 2400 } }))).toBe("hours");
	});
	it("counts free time as room", () => {
		expect(cloudFull(plan({ entitled: false, freeCloud: { eligible: true, minutesLeft: 20 } }))).toBeUndefined();
		expect(cloudFull(plan({ entitled: false, freeCloud: { eligible: true, minutesLeft: 0 } }))).toBe("plan");
	});
	it("leaves an unknown, exempt or contract account to the control plane", () => {
		expect(cloudFull(undefined)).toBeUndefined();
		expect(cloudFull(plan({ exempt: true, entitled: false }))).toBeUndefined();
		expect(cloudFull(plan({ billingMode: "contract", entitled: false }))).toBeUndefined();
	});
});

describe("autoChoice", () => {
	const at = { home: "computer", onComputer: true, inCloud: true, busy: false, full: false };
	it("stays beside the orchestrator", () => {
		expect(autoChoice(at)).toEqual({ place: "computer" });
		expect(autoChoice({ ...at, home: "cloud" })).toEqual({ place: "cloud" });
	});
	it("hands work from a busy computer to Cloud only while Cloud has room", () => {
		expect(autoChoice({ ...at, busy: true })).toEqual({ place: "cloud", why: "busy" });
		expect(autoChoice({ ...at, busy: true, full: true })).toEqual({ place: "computer", why: "cloudFull", ask: true });
	});
	it("uses this computer when Cloud is full, and says why", () => {
		expect(autoChoice({ ...at, home: "cloud", full: true })).toEqual({ place: "computer", why: "cloudFull" });
		expect(autoChoice({ ...at, home: "cloud", full: true, busy: true })).toEqual({ place: "computer", why: "cloudFull", ask: true });
	});
	it("needs a place there", () => {
		expect(autoChoice({ ...at, inCloud: false, busy: true })).toEqual({ place: "computer" });
		expect(autoChoice({ ...at, onComputer: false, home: "cloud" })).toEqual({ place: "cloud" });
		expect(autoChoice({ ...at, onComputer: false, home: "cloud", full: true })).toEqual({ place: "cloud", ask: true });
	});
});

describe("placeOf", () => {
	it("names the place of a project", () => {
		expect(placeOf({})).toBe("computer");
		expect(placeOf({ kind: "cloud" })).toBe("cloud");
		expect(placeOf({ hostId: "h1" })).toBe("h1");
	});
});

describe("cloudRoom", () => {
	it("is what the plan leaves, by whichever limit is nearer", () => {
		expect(cloudRoom(plan({ usage: { ...usage, activeWorkers: 1, runningWorkers: 1 } }))).toBe(2);
		expect(cloudRoom(plan({ usage: { ...usage, activeWorkers: 11, runningWorkers: 1 } }))).toBe(1);
		expect(cloudRoom(plan({ usage: { ...usage, activeWorkers: 13, runningWorkers: 4 } }))).toBe(0);
	});
	it("is unknown without a plan's numbers", () => {
		expect(cloudRoom(undefined)).toBeUndefined();
		expect(cloudRoom(plan({ exempt: true }))).toBeUndefined();
		expect(cloudRoom(plan({ limits: undefined }))).toBeUndefined();
	});
});

describe("fullFromRefusal", () => {
	it("says why from Cloud's code, and nothing for other failures", () => {
		expect(fullFromRefusal("WORKER_SLOTS_FULL")).toBe("slots");
		expect(fullFromRefusal("SESSION_LIMIT_REACHED")).toBe("slots");
		expect(fullFromRefusal("WEEKLY_LIMIT_REACHED")).toBe("hours");
		expect(fullFromRefusal("FREE_CLOUD_USED")).toBe("plan");
		expect(fullFromRefusal("REPO_NOT_FOUND")).toBeUndefined();
		expect(fullFromRefusal(undefined)).toBeUndefined();
	});
});
