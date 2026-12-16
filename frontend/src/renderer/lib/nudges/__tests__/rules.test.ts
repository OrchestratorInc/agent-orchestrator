// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CloudCpBillingSummary, CloudCpPlanLimits, CloudCpPlanOffer } from "../../cloud-cp/types";
import { DEFAULT_NUDGES_CONFIG, nudgesConfig, type NudgesConfig } from "../config";
import { canContinueOnCredits, nearLimitNudge, nextPlan, paysSelfServe, reengageNudge, tryCloudNudge, upgradeNudge } from "../rules";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function limits(plan: string, weeklySessionHours: number, maxRunningSandboxes: number): CloudCpPlanLimits {
	return { plan, maxActiveSandboxes: 10, maxRunningSandboxes, orchestratorSlots: 1, windowHours: 6, windowSessionHours: 6, weeklySessionHours, manualResetsPerMonth: 1 };
}

const PLANS: CloudCpPlanOffer[] = [
	{ name: "starter", id: "price_starter", limits: limits("starter", 20, 2) },
	{ name: "pro", id: "price_pro", limits: limits("pro", 80, 8) },
	{ name: "scale", id: "price_scale", limits: limits("scale", 400, 20) },
];

function summary(overrides: Partial<CloudCpBillingSummary> = {}, usage: Partial<NonNullable<CloudCpBillingSummary["usage"]>> = {}): CloudCpBillingSummary {
	return {
		enabled: true,
		exempt: false,
		billingMode: "self_serve",
		plan: "starter",
		entitled: true,
		subscriptionStatus: "active",
		currentPeriodEnd: "2026-12-14T00:00:00Z",
		limits: limits("starter", 20, 2),
		plans: PLANS,
		usage: {
			windowUsedMinutes: 0,
			windowLimitMinutes: 360,
			windowHours: 6,
			windowResetsAt: new Date(NOW + 2 * HOUR).toISOString(),
			weeklyUsedMinutes: 0,
			weeklyLimitMinutes: 1200,
			weeklyResetsAt: new Date(NOW + 3 * DAY).toISOString(),
			manualResetsAllowed: 1,
			manualResetsUsed: 0,
			activeOrchestrators: 0,
			activeWorkers: 0,
			runningOrchestrators: 0,
			runningWorkers: 0,
			...usage,
		},
		...overrides,
	};
}

const CONFIG: NudgesConfig = { ...DEFAULT_NUDGES_CONFIG };

describe("nudgesConfig", () => {
	it("is null without the object or while the deployment has nudges off", () => {
		expect(nudgesConfig(undefined)).toBeNull();
		expect(nudgesConfig({})).toBeNull();
		expect(nudgesConfig({ enabled: false, warnPct: 50 })).toBeNull();
	});

	it("takes each field over its default and drops bad ones", () => {
		const config = nudgesConfig({ enabled: true, warnPct: 80, urgentPct: 95, tryCloud: false, reengageDays: -2 });
		expect(config).toMatchObject({ warnPct: 80, urgentPct: 95, tryCloud: false, reengageDays: 10, upgrade: true });
	});

	it("falls back to both thresholds when they cross", () => {
		expect(nudgesConfig({ enabled: true, warnPct: 95, urgentPct: 90 })).toMatchObject({ warnPct: 75, urgentPct: 90 });
	});
});

describe("nearLimitNudge", () => {
	it("says nothing below warnPct, then warns, urges and says full", () => {
		expect(nearLimitNudge(summary({}, { windowUsedMinutes: 200 }), CONFIG, NOW)).toBeNull();
		expect(nearLimitNudge(summary({}, { windowUsedMinutes: 270 }), CONFIG, NOW)).toMatchObject({ level: "warn", scope: "window", percent: 75, leftMinutes: 90, windowHours: 6 });
		expect(nearLimitNudge(summary({}, { windowUsedMinutes: 330 }), CONFIG, NOW)).toMatchObject({ level: "urgent", percent: 91, leftMinutes: 30 });
		expect(nearLimitNudge(summary({}, { windowUsedMinutes: 359 }), CONFIG, NOW)).toMatchObject({ level: "urgent", percent: 99 });
		expect(nearLimitNudge(summary({}, { windowUsedMinutes: 360 }), CONFIG, NOW)).toMatchObject({ level: "full", percent: 100, leftMinutes: 0 });
	});

	it("picks the tighter of the window and the week, the week on a tie", () => {
		const both = nearLimitNudge(summary({}, { windowUsedMinutes: 280, weeklyUsedMinutes: 1100 }), CONFIG, NOW);
		expect(both).toMatchObject({ scope: "week", level: "urgent" });
		const tie = nearLimitNudge(summary({}, { windowUsedMinutes: 270, weeklyUsedMinutes: 900 }), CONFIG, NOW);
		expect(tie).toMatchObject({ scope: "week", level: "warn" });
	});

	it("keys each window apart, so a new window is a new nudge", () => {
		const first = nearLimitNudge(summary({}, { windowUsedMinutes: 330 }), CONFIG, NOW);
		const next = nearLimitNudge(summary({}, { windowUsedMinutes: 330, windowResetsAt: new Date(NOW + 8 * HOUR).toISOString() }), CONFIG, NOW);
		expect(first?.key).not.toBe(next?.key);
	});

	it("keeps one id for a window whose reset time is rendered again within the minute", () => {
		const resetsAt = NOW + 2 * HOUR;
		const first = nearLimitNudge(summary({}, { windowUsedMinutes: 330, windowResetsAt: new Date(resetsAt).toISOString() }), CONFIG, NOW);
		const again = nearLimitNudge(summary({}, { windowUsedMinutes: 330, windowResetsAt: new Date(resetsAt + 1_234).toISOString() }), CONFIG, NOW);
		expect(again?.key).toBe(first?.key);
	});

	it("says nothing at the limit while running on credits, and warns before it as usual", () => {
		const credits = { enabled: true, balance: 10, balanceMinutes: 600, pendingMinutes: 0, overflowEnabled: true, low: false };
		expect(nearLimitNudge(summary({ credits }, { windowUsedMinutes: 360 }), CONFIG, NOW)).toBeNull();
		// Not the urgent strip: it says the agents pause if they reach the limit
		// first, which is not so while they would run on credits past it.
		expect(nearLimitNudge(summary({ credits }, { windowUsedMinutes: 330 }), CONFIG, NOW)).toMatchObject({ level: "warn", percent: 91 });
		expect(nearLimitNudge(summary({ credits }, { windowUsedMinutes: 272 }), CONFIG, NOW)).toMatchObject({ level: "warn", percent: 75 });
		// Out of credits, the sessions are paused again.
		expect(nearLimitNudge(summary({ credits: { ...credits, balance: 0, balanceMinutes: 0 } }, { windowUsedMinutes: 360 }), CONFIG, NOW)?.level).toBe("full");
		// Continue on credits off, or credits not metered: the limit pauses them as before.
		expect(nearLimitNudge(summary({ credits: { ...credits, overflowEnabled: false } }, { windowUsedMinutes: 330 }), CONFIG, NOW)?.level).toBe("urgent");
		expect(nearLimitNudge(summary({ credits: { ...credits, enabled: false } }, { windowUsedMinutes: 360 }), CONFIG, NOW)?.level).toBe("full");
	});

	it("reads a window whose reset has passed as reset", () => {
		expect(nearLimitNudge(summary({}, { windowUsedMinutes: 360, windowResetsAt: new Date(NOW - 1000).toISOString() }), CONFIG, NOW)).toBeNull();
	});

	it("never shows for Free (the free hour has its own), contract orgs, or with near-limit off", () => {
		expect(nearLimitNudge(summary({ entitled: false, plan: "free" }, { windowUsedMinutes: 360 }), CONFIG, NOW)).toBeNull();
		expect(nearLimitNudge(summary({ billingMode: "contract" }, { windowUsedMinutes: 360 }), CONFIG, NOW)).toBeNull();
		expect(nearLimitNudge(summary({}, { windowUsedMinutes: 360 }), { ...CONFIG, nearLimit: false }, NOW)).toBeNull();
		expect(nearLimitNudge(summary({}, { windowUsedMinutes: 360 }), null, NOW)).toBeNull();
	});

	it("follows the server's thresholds", () => {
		expect(nearLimitNudge(summary({}, { windowUsedMinutes: 280 }), { ...CONFIG, warnPct: 80 }, NOW)).toBeNull();
		expect(nearLimitNudge(summary({}, { windowUsedMinutes: 300 }), { ...CONFIG, warnPct: 50, urgentPct: 80 }, NOW)).toMatchObject({ level: "urgent" });
	});
});

describe("upgradeNudge", () => {
	const hits = (limitDays: number) => ({ nudgeSignals: { limitDays, windowDays: 7 } });

	it("suggests the next plan to the account's signed-in person after upgradeLimitDays days at a limit", () => {
		expect(upgradeNudge(summary(hits(1)), CONFIG)).toBeNull();
		expect(upgradeNudge(summary(hits(3)), CONFIG)).toMatchObject({ plan: "starter", next: { name: "pro" }, limitDays: 3, hoursFactor: 4, agents: 8 });
	});

	it("never suggests on the top plan, while settling, or without signals", () => {
		expect(upgradeNudge(summary({ ...hits(5), plan: "scale", limits: limits("scale", 400, 20) }), CONFIG)).toBeNull();
		expect(upgradeNudge(summary({ ...hits(5), subscriptionStatus: "past_due" }), CONFIG)).toBeNull();
		expect(upgradeNudge(summary({ ...hits(5), cancelAt: "2026-12-30T00:00:00Z" }), CONFIG)).toBeNull();
		expect(upgradeNudge(summary(), CONFIG)).toBeNull();
		expect(upgradeNudge(summary(hits(5)), { ...CONFIG, upgrade: false })).toBeNull();
	});

	it("names only what the next plan adds", () => {
		const flat = summary({ ...hits(2), plans: [PLANS[0]!, { name: "pro", id: "p", limits: limits("pro", 20, 2) }] });
		const nudge = upgradeNudge(flat, CONFIG);
		expect(nudge?.hoursFactor).toBeUndefined();
		expect(nudge?.agents).toBeUndefined();
		expect(nextPlan(summary({ plan: "pro", limits: limits("pro", 80, 8) }))?.name).toBe("scale");
	});
});

describe("canContinueOnCredits", () => {
	const credits = (over: Record<string, unknown> = {}) => ({
		credits: { enabled: true, balance: 10, balanceMinutes: 600, pendingMinutes: 0, overflowEnabled: false, low: false, ...over },
	});

	it("offers it while credits are on, overflow is off and there is a balance", () => {
		expect(canContinueOnCredits(summary(credits()))).toBe(true);
	});

	it("not without credits, once overflow is on, or with no balance", () => {
		expect(canContinueOnCredits(summary())).toBe(false);
		expect(canContinueOnCredits(summary(credits({ enabled: false })))).toBe(false);
		expect(canContinueOnCredits(summary(credits({ overflowEnabled: true })))).toBe(false);
		expect(canContinueOnCredits(summary(credits({ balance: 0, balanceMinutes: 0 })))).toBe(false);
		expect(canContinueOnCredits(undefined)).toBe(false);
	});
});

describe("reengageNudge", () => {
	it("reminds a paying org whose cloud has been quiet for reengageDays", () => {
		const quiet = summary({ nudgeSignals: { limitDays: 0, windowDays: 7, lastSessionAt: new Date(NOW - 12 * DAY).toISOString() } });
		expect(reengageNudge(quiet, CONFIG, NOW)).toMatchObject({ idleDays: 12, plan: "starter", weeklyHours: 20, renewsAt: "2026-12-14T00:00:00Z" });
		const busy = summary({ nudgeSignals: { limitDays: 0, windowDays: 7, lastSessionAt: new Date(NOW - 2 * DAY).toISOString() } });
		expect(reengageNudge(busy, CONFIG, NOW)).toBeNull();
	});

	it("names an org that never ran a cloud session", () => {
		const never = reengageNudge(summary({ nudgeSignals: { limitDays: 0, windowDays: 7 } }), CONFIG, NOW);
		expect(never).toMatchObject({ kind: "reengage", plan: "starter" });
		expect(never?.idleDays).toBeUndefined();
	});

	it("never reminds Free, contract or canceling orgs", () => {
		const signals = { nudgeSignals: { limitDays: 0, windowDays: 7 } };
		expect(reengageNudge(summary({ ...signals, entitled: false, plan: "free" }), CONFIG, NOW)).toBeNull();
		expect(reengageNudge(summary({ ...signals, billingMode: "contract" }), CONFIG, NOW)).toBeNull();
		expect(reengageNudge(summary({ ...signals, cancelAt: "2026-12-30T00:00:00Z" }), CONFIG, NOW)).toBeNull();
		expect(reengageNudge(summary(signals), { ...CONFIG, reengage: false }, NOW)).toBeNull();
	});
});

describe("tryCloudNudge", () => {
	const base = { cloudEnabled: true, signedIn: true, config: CONFIG, publicTryCloud: false, hasCloudProject: false, localTasks: 5 };

	it("offers Cloud to someone with a few local tasks and no Cloud project", () => {
		expect(tryCloudNudge(base)).toEqual({ kind: "try_cloud", key: "try_cloud" });
		expect(tryCloudNudge({ ...base, localTasks: 4 })).toBeNull();
		expect(tryCloudNudge({ ...base, hasCloudProject: true })).toBeNull();
		expect(tryCloudNudge({ ...base, cloudEnabled: false })).toBeNull();
		expect(tryCloudNudge({ ...base, config: { ...CONFIG, tryCloud: false } })).toBeNull();
	});

	it("signed out, follows the public read", () => {
		expect(tryCloudNudge({ ...base, signedIn: false, config: null })).toBeNull();
		expect(tryCloudNudge({ ...base, signedIn: false, config: null, publicTryCloud: true })).not.toBeNull();
	});
});

describe("paysSelfServe", () => {
	it("is the self-serve org on a paid plan", () => {
		expect(paysSelfServe(summary())).toBe(true);
		expect(paysSelfServe(summary({ entitled: false }))).toBe(false);
		expect(paysSelfServe(summary({ enabled: false }))).toBe(false);
		expect(paysSelfServe(undefined)).toBe(false);
	});
});
