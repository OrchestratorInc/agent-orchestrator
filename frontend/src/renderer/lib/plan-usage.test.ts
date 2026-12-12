// @vitest-environment node
import { beforeEach, describe, expect, it } from "vitest";
import { appI18n } from "../i18n";
import type { CloudCpBillingSummary, CloudCpBillingUsage } from "./cloud-cp/types";
import {
	bannerDismissKey,
	formatHours,
	formatRelative,
	meterTone,
	planPill,
	planUsageBanner,
	projectedWeeklyLimitAt,
} from "./plan-usage";

const limits = {
	plan: "pro", maxActiveSandboxes: 50, maxRunningSandboxes: 50, orchestratorSlots: 20, windowHours: 6,
	windowSessionHours: 50, weeklySessionHours: 170, manualResetsPerMonth: 1,
};

function usage(overrides: Partial<CloudCpBillingUsage> = {}): CloudCpBillingUsage {
	return {
		windowUsedMinutes: 31 * 60, windowLimitMinutes: 50 * 60, windowHours: 6, windowResetsAt: "2026-12-04T12:00:00Z",
		weeklyUsedMinutes: 100 * 60, weeklyLimitMinutes: 170 * 60, weeklyResetsAt: "2026-12-08T16:27:00Z",
		manualResetsAllowed: 1, manualResetsUsed: 0,
		activeOrchestrators: 3, activeWorkers: 16, runningOrchestrators: 3, runningWorkers: 9,
		...overrides,
	};
}

function summary(overrides: Partial<CloudCpBillingSummary> = {}): CloudCpBillingSummary {
	return {
		enabled: true, exempt: false, billingMode: "self_serve", plan: "pro", subscriptionStatus: "active", entitled: true,
		billingInterval: "year", currentPeriodEnd: "2027-01-12T09:00:00Z", limits, usage: usage(),
		...overrides,
	};
}

describe("planUsageBanner", () => {
	it("shows nothing where plans don't apply, or while everything is under 80%", () => {
		expect(planUsageBanner(summary())).toBeNull();
		expect(planUsageBanner(summary({ exempt: true, subscriptionStatus: "past_due" }))).toBeNull();
		expect(planUsageBanner(summary({ billingMode: "off", subscriptionStatus: "past_due" }))).toBeNull();
		expect(planUsageBanner(summary({ enabled: false, subscriptionStatus: "past_due" }))).toBeNull();
	});

	it("picks the first banner that applies, in order", () => {
		const full = usage({ weeklyUsedMinutes: 170 * 60, windowUsedMinutes: 50 * 60, activeWorkers: 47 });
		expect(planUsageBanner(summary({ subscriptionStatus: "past_due", usage: full }))).toEqual({ kind: "payment" });
		expect(planUsageBanner(summary({ usage: full }))).toEqual({ kind: "weeklyReached" });
		expect(planUsageBanner(summary({ usage: { ...full, weeklyUsedMinutes: 143 * 60 } }))).toEqual({ kind: "windowReached" });
		expect(planUsageBanner(summary({ usage: { ...full, weeklyUsedMinutes: 143 * 60, windowUsedMinutes: 45 * 60 } })))
			.toEqual({ kind: "weeklyHigh", percent: 84 });
		expect(planUsageBanner(summary({ usage: { ...full, weeklyUsedMinutes: 100 * 60, windowUsedMinutes: 45 * 60 } })))
			.toEqual({ kind: "slotsFull", slots: 50 });
		expect(planUsageBanner(summary({ usage: usage({ windowUsedMinutes: 45 * 60 }) }))).toEqual({ kind: "windowHigh", percent: 90 });
	});

	it("claims no pause at a used-up limit while sessions run on credits, keeping the other banners", () => {
		const credits = {
			enabled: true, balance: 10, balanceMinutes: 600, pendingMinutes: 0, overflowEnabled: true, low: false,
			topUp: { minCredits: 5, maxCredits: 1000, unitAmount: 100, currency: "usd" },
		};
		const full = usage({ weeklyUsedMinutes: 170 * 60, windowUsedMinutes: 50 * 60 });
		expect(planUsageBanner(summary({ credits, usage: full }))).toBeNull();
		expect(planUsageBanner(summary({ credits, usage: { ...full, weeklyUsedMinutes: 100 * 60 } }))).toBeNull();
		expect(planUsageBanner(summary({ credits, usage: { ...full, weeklyUsedMinutes: 143 * 60 } }))).toEqual({ kind: "weeklyHigh", percent: 84 });
		expect(planUsageBanner(summary({ credits, usage: { ...full, activeWorkers: 47 } }))).toEqual({ kind: "slotsFull", slots: 50 });
		expect(planUsageBanner(summary({ credits, subscriptionStatus: "past_due", usage: full }))).toEqual({ kind: "payment" });
		// Without credits to run on, the limit still pauses sessions.
		expect(planUsageBanner(summary({ credits: { ...credits, overflowEnabled: false }, usage: full }))).toEqual({ kind: "weeklyReached" });
		expect(planUsageBanner(summary({ credits: { ...credits, balance: 0, balanceMinutes: 0 }, usage: full }))).toEqual({ kind: "weeklyReached" });
		expect(planUsageBanner(summary({ credits: { ...credits, enabled: false }, usage: { ...full, weeklyUsedMinutes: 100 * 60 } })))
			.toEqual({ kind: "windowReached" });
	});

	it("counts running slots against the running limit", () => {
		const capped = { ...limits, maxRunningSandboxes: 12 };
		expect(planUsageBanner(summary({ limits: capped }))).toEqual({ kind: "slotsFull", slots: 12 });
	});

	it("keys an amber banner to the reset it lasts until, and never a red one", () => {
		const current = usage();
		expect(bannerDismissKey("org-1", { kind: "weeklyHigh", percent: 84 }, current)).toBe("org-1:weeklyHigh:2026-12-08T16:27:00Z");
		expect(bannerDismissKey("org-1", { kind: "windowHigh", percent: 90 }, current)).toBe("org-1:windowHigh:2026-12-04T12:00:00Z");
		expect(bannerDismissKey("org-1", { kind: "weeklyReached" }, current)).toBeNull();
		expect(bannerDismissKey("org-1", { kind: "payment" }, current)).toBeNull();
	});
});

describe("meterTone", () => {
	it("turns amber at 80% and red when full", () => {
		expect(meterTone(79, 100)).toBe("normal");
		expect(meterTone(80, 100)).toBe("warn");
		expect(meterTone(100, 100)).toBe("full");
		expect(meterTone(5, 0)).toBe("normal");
	});
});

describe("projectedWeeklyLimitAt", () => {
	const days = (yesterday: number, today: number) => [
		{ date: "2026-12-02", sessionHours: 30 },
		{ date: "2026-12-03", sessionHours: yesterday },
		{ date: "2026-12-04", sessionHours: today },
	];

	it("projects the last day's pace to when the week's hours run out", () => {
		// Noon local: 36 hours since yesterday's midnight, 36 session hours in them,
		// so one session hour an hour, and 27 hours are left.
		const now = new Date(2026, 11, 4, 12, 0);
		const at = projectedWeeklyLimitAt(usage({ weeklyUsedMinutes: 143 * 60, weeklyResetsAt: "2027-01-01T00:00:00Z" }), days(24, 12), now);
		expect(at?.getTime()).toBe(now.getTime() + 27 * 3_600_000);
	});

	it("has nothing to say when the week resets first, or nothing ran lately", () => {
		const now = new Date(2026, 11, 4, 12, 0);
		const soon = new Date(now.getTime() + 3_600_000).toISOString();
		expect(projectedWeeklyLimitAt(usage({ weeklyUsedMinutes: 143 * 60, weeklyResetsAt: soon }), days(24, 12), now)).toBeNull();
		expect(projectedWeeklyLimitAt(usage({ weeklyUsedMinutes: 143 * 60 }), days(0, 0), now)).toBeNull();
		expect(projectedWeeklyLimitAt(usage({ weeklyUsedMinutes: 170 * 60 }), days(24, 12), now)).toBeNull();
	});
});

describe("planPill", () => {
	beforeEach(async () => {
		await appI18n.changeLanguage("en");
	});
	const t = appI18n.t.bind(appI18n);

	it("names the plan, how it's billed and what happens next", () => {
		expect(planPill(summary(), t, "en-GB")).toBe("Pro · Yearly · renews 12 Jan");
		expect(planPill(summary({ subscriptionStatus: "trialing", billingInterval: "month" }), t, "en-GB")).toBe("Pro · Monthly · trial ends 12 Jan");
		expect(planPill(summary({ cancelAt: "2026-12-20T09:00:00Z" }), t, "en-GB")).toBe("Pro · Yearly · ends 20 Dec");
		expect(planPill(summary({ subscriptionStatus: "past_due" }), t, "en-GB")).toBe("Pro · Yearly · payment overdue");
		expect(planPill(summary({ entitled: false, plan: "free", limits: undefined, usage: undefined }), t, "en-GB")).toBe("Free");
	});
});

describe("plan usage formatting", () => {
	it("formats session-minutes as hours", () => {
		expect(formatHours(252)).toBe("4.2");
		expect(formatHours(360)).toBe("6");
	});

	it("formats time until a reset", async () => {
		await appI18n.changeLanguage("en");
		const t = appI18n.t.bind(appI18n);
		const now = Date.parse("2026-10-10T12:00:00Z");
		expect(formatRelative("2026-10-10T13:20:00Z", t, now)).toBe("in 1 h 20 m");
		expect(formatRelative("2026-10-10T12:05:00Z", t, now)).toBe("in 5 m");
		expect(formatRelative("2026-10-10T11:00:00Z", t, now)).toBe("now");
	});
});
