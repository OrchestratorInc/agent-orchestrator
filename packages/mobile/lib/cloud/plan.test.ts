import { describe, expect, it } from "vitest";
import { cloudAgentsOffered, cloudPlanBlock, cloudPlanView, cloudSessionBilled, FREE_HOUR_BLOCK_MESSAGE, FREE_HOUR_PAUSED_BODY, FREE_HOUR_SHEET_BODY, FREE_HOUR_USED_CODE, FREE_HOUR_USED_MESSAGE, FREE_HOUR_USED_NOTE, formatPlanHours, freeHourFromSummary, freeHourOffer, freeHourPitch, freeHourRunning, freeHourShortLabel, freeHourTotalLabel, freeHourUsed, freePlanSummary, PLAN_DESKTOP_NOTE, planBlocksCloudSetup, planRefusalTitle } from "./plan";
import type { CloudBillingSummary } from "./types";

const NOW = Date.parse("2026-11-11T10:00:00Z");
const inMinutes = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();

const limits = { plan: "starter", maxActiveSandboxes: 10, maxRunningSandboxes: 3, orchestratorSlots: 1, windowHours: 5, windowSessionHours: 5, weeklySessionHours: 40, manualResetsPerMonth: 2 };
const usage = {
	windowUsedMinutes: 84, windowLimitMinutes: 300, windowHours: 5, windowResetsAt: inMinutes(130),
	weeklyUsedMinutes: 720, weeklyLimitMinutes: 2400, weeklyResetsAt: "2026-11-16T04:30:00Z",
	manualResetsAllowed: 2, manualResetsUsed: 0,
	activeOrchestrators: 1, activeWorkers: 3, runningOrchestrators: 1, runningWorkers: 1,
};
const paid: CloudBillingSummary = { enabled: true, billingMode: "self_serve", plan: "starter", subscriptionStatus: "active", entitled: true, limits, usage };
const free: CloudBillingSummary = { enabled: true, billingMode: "self_serve", plan: "free", entitled: false };

describe("cloudPlanView", () => {
	it("shows nothing where plans don't apply: no Stripe, or nothing billed", () => {
		expect(cloudPlanView({ ...paid, enabled: false }, NOW)).toEqual({ kind: "none" });
		expect(cloudPlanView({ ...paid, billingMode: "off" }, NOW)).toEqual({ kind: "none" });
		expect(cloudPlanView({ ...paid, billingMode: "contract" }, NOW)).toEqual({ kind: "none" });
	});

	it("puts an organization without an entitled subscription on Free, which runs no cloud agents", () => {
		expect(cloudPlanView(free, NOW)).toEqual({ kind: "free" });
		// A subscription that lapsed keeps its plan name on the organization until Stripe says otherwise.
		expect(cloudPlanView({ ...paid, entitled: false, subscriptionStatus: "canceled" }, NOW)).toEqual({ kind: "free" });
	});

	it("shows a paid plan's name, its two session-hour windows and its session counts", () => {
		const view = cloudPlanView(paid, NOW);
		expect(view).toMatchObject({ kind: "paid", name: "Starter", tone: "default" });
		if (view.kind !== "paid") throw new Error("paid");
		expect(view.meters).toEqual([
			{ key: "window", label: "Last 5 hours", value: "1.4 of 5 h", fraction: 0.28, severity: "normal", detail: "Resets in 2 h 10 m" },
			{ key: "week", label: "This week", value: "12 of 40 h", fraction: 0.3, severity: "normal", detail: expect.stringMatching(/^Resets /) },
		]);
		expect(view.running).toEqual({ value: "2 of 3", full: false });
		expect(view.total).toEqual({ value: "4 of 10", full: false });
	});

	it("drops the usage window that is no limit of its own, and the cap on a very large session total only", () => {
		const scale = cloudPlanView({
			...paid, plan: "scale",
			limits: { ...limits, plan: "scale", maxActiveSandboxes: 10000, maxRunningSandboxes: 1000 },
			usage: { ...usage, windowLimitMinutes: 24000, weeklyLimitMinutes: 24000, activeWorkers: 9999 },
		}, NOW);
		if (scale.kind !== "paid") throw new Error("paid");
		expect(scale.meters.map((meter) => meter.key)).toEqual(["week"]);
		expect(scale.running).toEqual({ value: "2 of 1000", full: false });
		expect(scale.total).toEqual({ value: "10000 of unlimited", full: false });
	});

	it("warns from 80% and goes red when a limit is reached, as the desktop does", () => {
		const near = cloudPlanView({ ...paid, usage: { ...usage, windowUsedMinutes: 250 } }, NOW);
		const full = cloudPlanView({ ...paid, usage: { ...usage, weeklyUsedMinutes: 2400, runningWorkers: 2, activeWorkers: 9 } }, NOW);
		if (near.kind !== "paid" || full.kind !== "paid") throw new Error("paid");
		expect(near.meters[0]).toMatchObject({ severity: "warn", value: "4.2 of 5 h" });
		expect(full.meters[1]).toMatchObject({ severity: "critical", fraction: 1 });
		expect(full.running).toMatchObject({ value: "3 of 3", full: true });
		expect(full.total).toMatchObject({ value: "10 of 10", full: true });
	});

	it("says beside the name when a payment failed, a plan is set to end, or a trial runs", () => {
		expect(cloudPlanView({ ...paid, subscriptionStatus: "past_due" }, NOW)).toMatchObject({ status: "Payment failed", tone: "bad" });
		expect(cloudPlanView({ ...paid, subscriptionStatus: "trialing" }, NOW)).toMatchObject({ status: "Trial", tone: "default" });
		expect(cloudPlanView({ ...paid, cancelAt: "2026-11-24T00:00:00Z" }, NOW)).toMatchObject({ status: expect.stringMatching(/^Ends \S/) });
		expect(cloudPlanView({ ...paid, subscriptionStatus: "past_due", cancelAt: "2026-11-24T00:00:00Z" }, NOW)).toMatchObject({ status: "Payment failed" });
		expect(cloudPlanView(paid, NOW)).not.toHaveProperty("status");
	});

	it("counts a plan set up before running caps as running all its sessions", () => {
		const view = cloudPlanView({ ...paid, limits: { ...limits, maxRunningSandboxes: 0, maxActiveSandboxes: 4 } }, NOW);
		expect(view.kind === "paid" && view.running?.value).toBe("2 of 4");
	});

	it("leaves out the usage it wasn't sent", () => {
		const view = cloudPlanView({ ...paid, usage: undefined }, NOW);
		expect(view).toMatchObject({ kind: "paid", name: "Starter", meters: [] });
		expect(view.kind === "paid" && view.running).toBeUndefined();
	});
});

// The contract lets an entitled plan come without its limits: that is a paid
// plan whose numbers aren't known, not Free.
describe("an entitled plan without its limits", () => {
	const unknown: CloudBillingSummary = { enabled: true, billingMode: "self_serve", plan: "starter", entitled: true };
	it("is shown as the plan it is, with nothing to measure", () => {
		expect(cloudPlanView(unknown, NOW)).toEqual({ kind: "paid", name: "Starter", tone: "default", meters: [] });
	});
	it("neither blocks a task nor hides Cloud", () => {
		expect(cloudPlanBlock(unknown, NOW)).toBeUndefined();
		expect(cloudAgentsOffered({ status: "ready", summary: unknown })).toBe(true);
	});
});

// Plans sell the Cloud VM (boat, or Freestyle), and Coder for an organization that doesn't run it
// free; one with its own Coder or the coder capability keeps its Coder sessions
// on Free. Every organization may connect a Coder (customCoder), which alone
// gives it none to run on.
describe("what a plan pays for", () => {
	const coderFree = { providers: ["boat", "coder"], defaultProvider: "coder", customCoder: true };
	const mayConnectCoder = { providers: ["boat"], defaultProvider: "boat", customCoder: true };
	it("counts the Cloud VM (boat or Freestyle) always, Coder unless the organization runs it free, and nothing else", () => {
		expect(cloudSessionBilled("freestyle", coderFree)).toBe(true);
		expect(cloudSessionBilled("boat", coderFree)).toBe(true);
		expect(cloudSessionBilled(undefined, { providers: ["boat"], defaultProvider: "boat", customCoder: false })).toBe(true);
		expect(cloudSessionBilled("coder", coderFree)).toBe(false);
		expect(cloudSessionBilled("coder", { providers: ["freestyle", "coder"], defaultProvider: "freestyle", customCoder: false })).toBe(true);
		expect(cloudSessionBilled("docker", coderFree)).toBe(false);
		// The project names none: the organization's default.
		expect(cloudSessionBilled(undefined, coderFree)).toBe(false);
		// Not known yet: as billed, so Free still says so.
		expect(cloudSessionBilled(undefined, undefined)).toBe(true);
	});
	// The page offers coding agents and projects to a Free organization with
	// free Coder, so Free can't say it has no cloud agents there.
	it("says what Free includes: Coder only where Coder runs free, else no cloud agents", () => {
		expect(freePlanSummary(coderFree)).toBe("Coder only");
		expect(freePlanSummary({ providers: ["boat", "coder"], customCoder: false })).toBe("No cloud agents");
		expect(freePlanSummary(undefined)).toBe("No cloud agents");
	});

	it("lets a Free organization start a task on its free Coder, and keeps Cloud offered", () => {
		expect(cloudPlanBlock(free, NOW, cloudSessionBilled("coder", coderFree))).toBeUndefined();
		expect(cloudPlanBlock(free, NOW, cloudSessionBilled("freestyle", coderFree))).toMatchObject({ reason: "plan" });
		expect(cloudAgentsOffered({ status: "ready", summary: free }, coderFree)).toBe(true);
		expect(cloudAgentsOffered({ status: "ready", summary: free }, { providers: ["boat", "coder"], customCoder: false })).toBe(false);
	});

	it("doesn't take leave to connect a Coder for having one", () => {
		expect(cloudAgentsOffered({ status: "ready", summary: free }, mayConnectCoder)).toBe(false);
		expect(freePlanSummary(mayConnectCoder)).toBe("No cloud agents");
		expect(cloudSessionBilled(undefined, mayConnectCoder)).toBe(true);
		expect(cloudSessionBilled("coder", mayConnectCoder)).toBe(true);
	});
});

describe("cloudPlanBlock", () => {
	it("blocks a new cloud task on Free, with nothing to wait for, and says where plans are managed", () => {
		expect(cloudPlanBlock(free, NOW)).toEqual({ reason: "plan", message: "Your organization's Free plan doesn't include cloud agents. Plans are managed in Orchestrator on your desktop." });
	});

	it("leaves nothing to set up on Free, while a spent window still lets the task be set up", () => {
		expect(planBlocksCloudSetup(cloudPlanBlock(free, NOW))).toBe(true);
		expect(planBlocksCloudSetup(cloudPlanBlock({ ...paid, usage: { ...usage, windowUsedMinutes: 300 } }, NOW))).toBe(false);
		expect(planBlocksCloudSetup(undefined)).toBe(false);
	});

	it("blocks it while a usage window is spent, and says when it lifts", () => {
		expect(cloudPlanBlock({ ...paid, usage: { ...usage, windowUsedMinutes: 300 } }, NOW)).toEqual({
			reason: "window", message: "You've used your plan's 5 session hours for now. Resets in 2 h 10 m.",
		});
		expect(cloudPlanBlock({ ...paid, usage: { ...usage, weeklyUsedMinutes: 2400 } }, NOW)).toMatchObject({ reason: "week", message: expect.stringMatching(/^You've used your plan's 40 session hours this week\. Resets /) });
	});

	it("lets a spent window go once its reset time has passed, since the numbers it was read with are old", () => {
		expect(cloudPlanBlock({ ...paid, usage: { ...usage, windowUsedMinutes: 300, windowResetsAt: inMinutes(-1) } }, NOW)).toBeUndefined();
	});

	it("leaves full slots to the control plane, which counts them at the moment of the request", () => {
		expect(cloudPlanBlock({ ...paid, usage: { ...usage, runningWorkers: 2, activeWorkers: 9 } }, NOW)).toBeUndefined();
	});

	it("blocks nothing where plans don't apply", () => {
		expect(cloudPlanBlock({ ...free, enabled: false }, NOW)).toBeUndefined();
		expect(cloudPlanBlock({ ...free, billingMode: "off" }, NOW)).toBeUndefined();
		expect(cloudPlanBlock(undefined, NOW)).toBeUndefined();
	});
});

describe("cloudAgentsOffered", () => {
	it("offers the coding agents only where the organization can run cloud agents", () => {
		expect(cloudAgentsOffered({ status: "ready", summary: paid })).toBe(true);
		expect(cloudAgentsOffered({ status: "ready", summary: free })).toBe(false);
		// Plans that don't apply never take them away.
		expect(cloudAgentsOffered({ status: "ready", summary: { ...free, enabled: false } })).toBe(true);
	});

	it("waits for the plan rather than showing them and taking them away", () => {
		expect(cloudAgentsOffered({ status: "loading" })).toBeUndefined();
	});

	it("leaves them offered when the plan can't be read, since the control plane still decides", () => {
		expect(cloudAgentsOffered({ status: "failed" })).toBe(true);
		expect(cloudAgentsOffered(undefined)).toBe(true);
	});
});

describe("plan copy", () => {
	it("points to the desktop without a link, price, or upgrade", () => {
		expect(PLAN_DESKTOP_NOTE).toBe("Plans are managed in Orchestrator on your desktop.");
		expect(PLAN_DESKTOP_NOTE).not.toMatch(/https?:|\$|upgrade|buy|subscribe/i);
	});

	it("writes session-hours as the desktop does: one decimal, none when whole", () => {
		expect(formatPlanHours(252)).toBe("4.2");
		expect(formatPlanHours(360)).toBe("6");
		expect(formatPlanHours(0)).toBe("0");
	});

	it("titles a refusal by what stopped it", () => {
		expect(planRefusalTitle("PLAN_REQUIRED")).toBe("Cloud agents aren't on your plan");
		expect(planRefusalTitle("WINDOW_LIMIT_REACHED")).toBe("Usage limit reached");
		expect(planRefusalTitle("WEEKLY_LIMIT_REACHED")).toBe("Weekly limit reached");
		expect(planRefusalTitle("WORKER_SLOTS_FULL")).toBe("All running sessions in use");
		expect(planRefusalTitle("ORCHESTRATOR_SLOTS_FULL")).toBe("Orchestrator already running");
		expect(planRefusalTitle("SESSION_LIMIT_REACHED")).toBe("Session limit reached");
		expect(planRefusalTitle(undefined)).toBe("Your plan");
	});
});

// The free first hour: a new person's Free organization runs cloud agents on
// Starter's limits until its minutes are used, as the desktop's cloud-free.ts reads it.
describe("the free first hour", () => {
	const hour = { enabled: true, eligible: true, minutesTotal: 60, minutesUsed: 0, minutesLeft: 60, exhausted: false, idlePauseMinutes: 10 };
	const fresh: CloudBillingSummary = { ...free, freeCloud: hour };
	const partly: CloudBillingSummary = { ...free, freeCloud: { ...hour, minutesUsed: 19, minutesLeft: 41 } };
	const used: CloudBillingSummary = { ...free, freeCloud: { ...hour, minutesUsed: 60, minutesLeft: 0, exhausted: true } };
	const usedElsewhere: CloudBillingSummary = { ...free, freeCloud: { ...hour, eligible: false } };
	const off: CloudBillingSummary = { ...free, freeCloud: { ...hour, enabled: false } };

	it("reads the allowance field by field, and nothing from a malformed one", () => {
		expect(freeHourFromSummary(fresh)).toEqual(hour);
		expect(freeHourFromSummary(free)).toBeUndefined();
		expect(freeHourFromSummary({ freeCloud: { ...hour, minutesLeft: "60" } as never })).toBeUndefined();
		expect(freeHourFromSummary({ freeCloud: { ...hour, eligible: undefined } as never })).toBeUndefined();
	});

	it("runs only for a Free organization that can still use it", () => {
		expect(freeHourRunning(fresh)).toEqual(hour);
		expect(freeHourRunning(partly)?.minutesLeft).toBe(41);
		for (const summary of [used, usedElsewhere, off, free, { ...paid, freeCloud: hour }, { ...fresh, billingMode: "contract" as const }]) {
			expect(freeHourRunning(summary)).toBeUndefined();
		}
	});

	it("shows the hour's minutes as the plan, and offers cloud agents while it runs", () => {
		const view = cloudPlanView(partly, NOW);
		expect(view).toMatchObject({ kind: "freeHour", minutesLeft: 41, minutesTotal: 60, meter: { key: "freeHour", label: "Free hour", value: "41 min left", severity: "normal" } });
		expect(cloudPlanView({ ...free, freeCloud: { ...hour, minutesUsed: 50, minutesLeft: 10 } }, NOW)).toMatchObject({ meter: { severity: "warn" } });
		expect(cloudAgentsOffered({ status: "ready", summary: fresh })).toBe(true);
		expect(cloudPlanBlock(fresh, NOW)).toBeUndefined();
	});

	it("still holds a task to the hour's usage windows when it is sent them", () => {
		const spent = { ...partly, usage: { ...usage, windowUsedMinutes: 300 } };
		expect(cloudPlanBlock(spent, NOW)).toMatchObject({ reason: "window" });
		expect(planBlocksCloudSetup(cloudPlanBlock(spent, NOW))).toBe(false);
	});

	it("says the hour is used, and that the work is kept, once it runs out", () => {
		expect(freeHourUsed(used)).toBe(true);
		expect(cloudPlanView(used, NOW)).toEqual({ kind: "free", freeHourUsed: true });
		expect(cloudAgentsOffered({ status: "ready", summary: used })).toBe(false);
		const block = cloudPlanBlock(used, NOW);
		expect(block).toEqual({ reason: "freeHourUsed", message: FREE_HOUR_BLOCK_MESSAGE });
		expect(FREE_HOUR_BLOCK_MESSAGE).toContain(PLAN_DESKTOP_NOTE);
		expect(planBlocksCloudSetup(block)).toBe(true);
		expect(FREE_HOUR_USED_MESSAGE).toMatch(/saved/);
		// Each fits the two lines it is shown in, and none asks to buy.
		for (const copy of [FREE_HOUR_USED_MESSAGE, FREE_HOUR_BLOCK_MESSAGE, FREE_HOUR_SHEET_BODY, FREE_HOUR_PAUSED_BODY, FREE_HOUR_USED_NOTE]) {
			expect(copy.length).toBeLessThanOrEqual(110);
			expect(copy).not.toMatch(/trial|upgrade|buy|price|\$/i);
		}
		expect(planRefusalTitle(FREE_HOUR_USED_CODE)).toBe("Your free hour is used");
	});

	it("is plain Free when the person used the hour elsewhere or none is configured", () => {
		expect(freeHourUsed(usedElsewhere)).toBe(false);
		expect(cloudPlanView(usedElsewhere, NOW)).toEqual({ kind: "free" });
		expect(cloudPlanBlock(usedElsewhere, NOW)?.reason).toBe("plan");
		expect(cloudPlanBlock(off, NOW)?.reason).toBe("plan");
	});

	it("offers the hour where Cloud is chosen: its length first, then what is left", () => {
		expect(freeHourOffer(fresh)).toBe("1 hour free");
		expect(freeHourOffer(partly)).toBe("Free hour · 41 min left");
		expect(freeHourOffer(used)).toBeUndefined();
		expect(freeHourOffer(paid)).toBeUndefined();
		expect(freeHourTotalLabel(120)).toBe("2 hours free");
		expect(freeHourTotalLabel(90)).toBe("90 min free");
		expect(freeHourShortLabel(41)).toBe("41 free min left");
	});

	it("pitches the hour where a new person starts, only before any of it is used", () => {
		expect(freeHourPitch(fresh)).toBe("Your first hour in Orchestrator Cloud is free.");
		expect(freeHourPitch({ ...free, freeCloud: { ...hour, minutesTotal: 90, minutesLeft: 90 } })).toBe("Your first 90 minutes in Orchestrator Cloud are free.");
		expect(freeHourPitch(partly)).toBeUndefined();
		expect(freeHourPitch(used)).toBeUndefined();
	});
});
