import { isUnlimitedSessionTotal, usageWindowApplies } from "../../../shared/cloud/plan-limits";
import type { CloudBillingSummary, CloudCredits, CloudFreeHour, CloudOffering, CloudPlanLimits } from "./types";

// What the phone shows of the organization's AO Cloud plan: the same numbers
// the desktop's Plans page shows (frontend BillingSection), in the app's own
// words. Nothing here sells a plan: the phone never links to checkout, prices
// or upgrades, so it stays a companion to the desktop under the App Store's
// rules. Plans are chosen on the desktop, and the phone says only that
// (PLAN_DESKTOP_NOTE), with no link.

/** Where a plan is chosen or fixed, said wherever the plan stops someone. */
export const PLAN_DESKTOP_NOTE = "Plans are managed in Orchestrator on your desktop.";

/** The 402 refusal for creating or waking a session once the free hour is used. */
export const FREE_HOUR_USED_CODE = "FREE_CLOUD_USED";
/** A session's pausedReason when the control plane paused it because the free hour ran out. */
export const FREE_HOUR_PAUSED_REASON = "free_cloud_used";
// Once the free hour is used, each place says only what its own title and
// surroundings don't, in two lines at most: the hour is used, the work is
// saved, and plans are managed on the desktop. Facts only, no call to buy:
// outside the US storefront the App Store bars encouraging a purchase made
// elsewhere (guideline 3.1.3), and Play's payments policy does the same. No
// price, no trial, no link, no "upgrade".

/** The refusal's own words wherever it is shown alone (Cloud's ask to start a trial replaced). */
export const FREE_HOUR_USED_MESSAGE = "Your free Cloud hour is used. Your work is saved and picks up where it left off once you're on a plan.";
/** New task, where nothing else says it: the hour, the work, and where plans are. */
export const FREE_HOUR_BLOCK_MESSAGE = `Your free Cloud hour is used. Your work is saved. ${PLAN_DESKTOP_NOTE}`;
/** Under the plan sheet's "Your free hour is used", above its own desktop note. */
export const FREE_HOUR_SHEET_BODY = "Your work is saved and picks up where it left off once you're on a plan.";
/** Under a paused session's "Your free hour is used" (its banner shows two lines). */
export const FREE_HOUR_PAUSED_BODY = `Its work is saved and resumes once you're on a plan. ${PLAN_DESKTOP_NOTE}`;
/** Settings' plan footer once the hour is used. */
export const FREE_HOUR_USED_NOTE = `Your work is saved. ${PLAN_DESKTOP_NOTE}`;

// Usage credits follow the same rule: the phone shows the balance and spends
// it (running past the plan's limits on credits), and never sells credits.
// Where they run out it says only where credits are managed, with no link.

/** Where credits are bought, said where they run out. */
export const CREDITS_DESKTOP_NOTE = "Credits are managed in Orchestrator on your desktop.";
/** The refusal for a session the organization's credits can't pay for (402). */
export const CREDITS_REQUIRED_CODE = "CREDITS_REQUIRED";

/** How full a meter is: the desktop's thresholds, 80% and the limit. */
export type PlanSeverity = "normal" | "warn" | "critical";

export type PlanMeter = {
	key: "window" | "week" | "freeHour";
	label: string;
	/** "1.4 of 5 h" */
	value: string;
	/** 0–1, held at 1 past the limit. */
	fraction: number;
	severity: PlanSeverity;
	/** When the window lifts: "Resets in 2 h 10 m". */
	detail?: string;
};

export type CloudPlanView =
	/** Plans don't apply: no Stripe on the deployment, or nothing the organization runs is billed. */
	| { kind: "none" }
	/** No entitled subscription: Free, which runs no cloud sessions. `freeHourUsed` once its free hour ran out. */
	| { kind: "free"; freeHourUsed?: true }
	/** Free, running on its free first hour: cloud agents run until the minutes are used. */
	| { kind: "freeHour"; minutesLeft: number; minutesTotal: number; meter: PlanMeter }
	| {
		kind: "paid";
		name: string;
		/** Said beside the name when it changes what the plan does: a failed payment, an end date, a trial. */
		status?: string;
		tone: "default" | "bad";
		meters: PlanMeter[];
		running?: { value: string; full: boolean };
		total?: { value: string; full: boolean };
	};

/** Plans apply only to a self-serve organization on a deployment with Stripe. */
function plansApply(summary: CloudBillingSummary): boolean {
	return summary.enabled && (summary.billingMode === undefined || summary.billingMode === "self_serve") && !summary.exempt;
}

export function cloudPlanView(summary: CloudBillingSummary, now = Date.now()): CloudPlanView {
	if (!plansApply(summary)) return { kind: "none" };
	// Free is the entitlement's answer; an entitled plan whose limits didn't
	// come is still that plan, with nothing to measure. While the free hour
	// runs, Free runs cloud agents on it.
	if (!summary.entitled) {
		const free = freeHourRunning(summary);
		if (free) return { kind: "freeHour", minutesLeft: free.minutesLeft, minutesTotal: free.minutesTotal, meter: freeHourMeter(free) };
		return freeHourUsed(summary) ? { kind: "free", freeHourUsed: true } : { kind: "free" };
	}
	const { limits, usage } = summary;
	const status = summary.subscriptionStatus === "past_due"
		? "Payment failed"
		: summary.cancelAt
			? `Ends ${shortDay(summary.cancelAt)}`
			: summary.subscriptionStatus === "trialing" ? "Trial" : undefined;
	const view: CloudPlanView = {
		kind: "paid",
		name: planName(limits?.plan || summary.plan),
		tone: summary.subscriptionStatus === "past_due" ? "bad" : "default",
		meters: [],
		...(status ? { status } : {}),
	};
	if (!usage || !limits) return view;
	view.meters = [
		...(usageWindowApplies(usage.windowLimitMinutes, usage.weeklyLimitMinutes)
			? [meter("window", windowLabel(usage.windowHours || limits.windowHours), usage.windowUsedMinutes, usage.windowLimitMinutes, resetIn(usage.windowResetsAt, now))]
			: []),
		meter("week", "This week", usage.weeklyUsedMinutes, usage.weeklyLimitMinutes, resetOn(usage.weeklyResetsAt, now)),
	];
	const slots = runningSlots(limits);
	const running = usage.runningOrchestrators + usage.runningWorkers;
	view.running = { value: `${running} of ${slots}`, full: running >= slots };
	const active = usage.activeOrchestrators + usage.activeWorkers;
	const unlimited = isUnlimitedSessionTotal(limits.maxActiveSandboxes);
	view.total = { value: `${active} of ${unlimited ? "unlimited" : limits.maxActiveSandboxes}`, full: !unlimited && active >= limits.maxActiveSandboxes };
	return view;
}

/**
 * Whether the organization's Coder sessions run outside its plan: on its own
 * Coder, or free by the coder capability. `customCoder` alone says only that it
 * may connect a Coder; `providers` lists Coder once there is one to run on.
 */
function runsOwnCoder(offering: Pick<CloudOffering, "customCoder" | "providers"> | undefined): boolean {
	return offering?.customCoder === true && offering.providers.includes("coder");
}

/**
 * Whether to offer what only matters where the organization can run cloud
 * agents (the coding agents' sign-ins, GitHub access, new cloud projects):
 * never on Free, where a project could never run anything, unless its free
 * hour is still there to run on. Undefined until
 * the plan is read, so nothing flashes in on Free or out on a paid plan; a
 * plan that can't be read leaves them offered, as the control plane still
 * decides.
 */
export function cloudAgentsOffered(
	plan: { status: "loading" | "ready" | "failed"; summary?: CloudBillingSummary } | undefined,
	offering?: Pick<CloudOffering, "customCoder" | "providers">,
): boolean | undefined {
	// Coder that the organization runs free still works on Free.
	if (runsOwnCoder(offering)) return true;
	if (!plan || plan.status === "failed" || !plan.summary) return plan?.status === "loading" ? undefined : true;
	return cloudPlanView(plan.summary).kind !== "free";
}

/**
 * Whether a session on `provider` counts against the plan, as the control
 * plane decides (sandboxBilledTx): the Cloud VM (boat, or Freestyle for the
 * sessions still on it) always, Coder unless the
 * organization runs it free (its own Coder, or the coder capability), and no
 * other provider. A project that names none runs on the organization's
 * default. Unknown, it counts, so Free still says so.
 */
export function cloudSessionBilled(provider: string | undefined, offering: Pick<CloudOffering, "customCoder" | "defaultProvider" | "providers"> | undefined): boolean {
	if (!offering) return true;
	const effective = provider || offering.defaultProvider;
	if (effective === "boat" || effective === "freestyle") return true;
	if (effective === "coder") return !runsOwnCoder(offering);
	return false;
}

export type CloudPlanBlock = {
	reason: "plan" | "freeHourUsed" | "window" | "week";
	message: string;
	/** A spent window the organization's credits could run past, once running on credits is turned on. */
	continueOnCredits?: true;
};

/**
 * Why a new cloud task can't start, known before it is sent: Free, or a
 * session-hour window spent. Full slots are left to the control plane, which
 * counts them at the moment of the request; a spent window whose reset time
 * has passed is let through, since the numbers it was read with are old.
 * A spent window is no block while the organization runs on credits past
 * its plan's limits: the session starts on credits, and the control plane
 * still refuses one the balance can't pay for (CREDITS_REQUIRED).
 */
export function cloudPlanBlock(summary: CloudBillingSummary | undefined, now = Date.now(), billed = true): CloudPlanBlock | undefined {
	// A session the plan doesn't pay for (free Coder) isn't the plan's to stop.
	if (!summary || !billed || !plansApply(summary)) return undefined;
	if (!summary.entitled && !freeHourRunning(summary)) {
		return freeHourUsed(summary)
			? { reason: "freeHourUsed", message: FREE_HOUR_BLOCK_MESSAGE }
			: { reason: "plan", message: `Your organization's Free plan doesn't include cloud agents. ${PLAN_DESKTOP_NOTE}` };
	}
	const limit = planLimitReached(summary, now);
	if (!limit || runsOnCredits(summary)) return undefined;
	const usage = summary.usage!;
	const base = limit === "window"
		? withReset(`You've used your plan's ${formatPlanHours(usage.windowLimitMinutes)} session hours for now.`, resetIn(usage.windowResetsAt, now))
		: withReset(`You've used your plan's ${formatPlanHours(usage.weeklyLimitMinutes)} session hours this week.`, resetOn(usage.weeklyResetsAt, now));
	if (canContinueOnCredits(summary)) return { reason: limit, message: base, continueOnCredits: true };
	// Turned on with nothing left to run on: say why credits don't carry it.
	const credits = cloudCredits(summary);
	if (credits?.overflowEnabled && summary.entitled) return { reason: limit, message: `${base} Your usage credits are used up. ${CREDITS_DESKTOP_NOTE}` };
	return { reason: limit, message: base };
}

/**
 * Which of the plan's session-hour limits is spent, if any: the window first.
 * Free has none of its own (its free hour runs on Starter's, and stops as the
 * hour does), so only an entitled plan's usage counts here.
 */
export function planLimitReached(summary: CloudBillingSummary | undefined, now = Date.now()): "window" | "week" | undefined {
	if (!summary || !plansApply(summary)) return undefined;
	const usage = summary.usage;
	if (!usage) return undefined;
	if (usageWindowApplies(usage.windowLimitMinutes, usage.weeklyLimitMinutes) && spent(usage.windowUsedMinutes, usage.windowLimitMinutes, usage.windowResetsAt, now)) return "window";
	if (spent(usage.weeklyUsedMinutes, usage.weeklyLimitMinutes, usage.weeklyResetsAt, now)) return "week";
	return undefined;
}

// ---------------------------------------------------------------------------
// Usage credits
// ---------------------------------------------------------------------------

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The summary's `credits`, checked field by field: undefined when the control
 * plane has none, doesn't meter them for this organization, or sent a field of
 * the wrong type, so a malformed answer never shows a wrong balance.
 */
export function cloudCredits(summary: Pick<CloudBillingSummary, "credits"> | undefined): CloudCredits | undefined {
	const raw = summary?.credits as Record<string, unknown> | undefined;
	if (!raw || typeof raw !== "object" || raw.enabled !== true) return undefined;
	const balance = finiteNumber(raw.balance);
	const balanceMinutes = finiteNumber(raw.balanceMinutes);
	if (balance === undefined || balanceMinutes === undefined || typeof raw.overflowEnabled !== "boolean") return undefined;
	const nextExpiryMinutes = finiteNumber(raw.nextExpiryMinutes);
	return {
		enabled: true,
		balance,
		balanceMinutes,
		pendingMinutes: finiteNumber(raw.pendingMinutes) ?? 0,
		overflowEnabled: raw.overflowEnabled,
		low: raw.low === true,
		...(typeof raw.nextExpiry === "string" ? { nextExpiry: raw.nextExpiry } : {}),
		...(nextExpiryMinutes !== undefined ? { nextExpiryMinutes } : {}),
	};
}

/** Running past the plan's limits on credits: turned on, with credits left to run on. */
export function runsOnCredits(summary: CloudBillingSummary | undefined): boolean {
	const credits = cloudCredits(summary);
	return Boolean(credits?.overflowEnabled && credits.balanceMinutes > 0);
}

/**
 * Whether turning running on credits on would carry the organization past
 * its plan's limits: a plan to extend (Free pauses at its limit either way),
 * not turned on yet, and credits to run on. The control plane still decides.
 */
export function canContinueOnCredits(summary: CloudBillingSummary | undefined): boolean {
	if (!summary || !plansApply(summary) || !summary.entitled) return false;
	const credits = cloudCredits(summary);
	return Boolean(credits && !credits.overflowEnabled && credits.balanceMinutes > 0);
}

/**
 * Whether the person may turn running on credits on or off: the control plane
 * lets owners and admins. A role the phone doesn't know leaves it to the
 * control plane, which answers 403 ORG_ADMIN_REQUIRED.
 */
export function canManageCredits(role: string | undefined): boolean {
	const trimmed = role?.trim().toLowerCase();
	return !trimmed || trimmed === "owner" || trimmed === "admin";
}

/** Credits with at most two decimals: 12.5 → "12.5 credits", 1 → "1 credit". */
export function creditsLabel(credits: number): string {
	const rounded = Math.round(credits * 100) / 100;
	const text = Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0$/, "");
	return `${text} ${rounded === 1 ? "credit" : "credits"}`;
}

/**
 * What a CREDITS_REQUIRED refusal says on the phone, by what the credits were
 * for (its details.usage): running past the plan's limit, or the
 * organization's own compute. Cloud's own sentence asks to top up, which the
 * phone doesn't say.
 */
export function creditsRequiredMessage(usage: unknown): string {
	return usage === "overflow"
		? `Your plan's usage limit is reached, and your usage credits don't cover running past it. ${CREDITS_DESKTOP_NOTE}`
		: `Your usage credits don't cover this session. ${CREDITS_DESKTOP_NOTE}`;
}

/**
 * Whether `block` leaves nothing to set up for a cloud task: on Free (its free
 * hour used, or none) there is no cloud project to create and no agent to
 * connect (those entries are hidden), so New task says only the plan. A spent
 * window still lets them be set up for when it lifts.
 */
export function planBlocksCloudSetup(block: ReturnType<typeof cloudPlanBlock>): boolean {
	return block?.reason === "plan" || block?.reason === "freeHourUsed";
}

// ---------------------------------------------------------------------------
// The free first hour (the desktop's cloud-free.ts, in the phone's words)
// ---------------------------------------------------------------------------

function wholeMinutes(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : undefined;
}

/**
 * The summary's `freeCloud`, checked field by field: undefined when absent (no
 * allowance configured, an older control plane) or when any field has the
 * wrong type, so a malformed answer never shows a wrong count.
 */
export function freeHourFromSummary(summary: Pick<CloudBillingSummary, "freeCloud"> | undefined): CloudFreeHour | undefined {
	const raw = summary?.freeCloud as Record<string, unknown> | undefined;
	if (!raw || typeof raw !== "object") return undefined;
	const { enabled, eligible, exhausted } = raw;
	const minutesTotal = wholeMinutes(raw.minutesTotal);
	const minutesUsed = wholeMinutes(raw.minutesUsed);
	const minutesLeft = wholeMinutes(raw.minutesLeft);
	const idlePauseMinutes = wholeMinutes(raw.idlePauseMinutes);
	if (typeof enabled !== "boolean" || typeof eligible !== "boolean" || typeof exhausted !== "boolean") return undefined;
	if (minutesTotal === undefined || minutesUsed === undefined || minutesLeft === undefined || idlePauseMinutes === undefined) return undefined;
	return { enabled, eligible, minutesTotal, minutesUsed, minutesLeft, exhausted, idlePauseMinutes };
}

/** The free hour this Free organization runs on now: minutes left, not used up, not on a plan. */
export function freeHourRunning(summary: CloudBillingSummary | undefined): CloudFreeHour | undefined {
	if (!summary || !plansApply(summary) || summary.entitled) return undefined;
	const free = freeHourFromSummary(summary);
	return free && free.enabled && free.eligible && !free.exhausted && free.minutesLeft > 0 ? free : undefined;
}

/** This Free organization used up its free hour: what stops it is the hour, not Free itself. */
export function freeHourUsed(summary: CloudBillingSummary | undefined): boolean {
	if (!summary || !plansApply(summary) || summary.entitled) return false;
	const free = freeHourFromSummary(summary);
	return Boolean(free?.enabled && (free.exhausted || (free.eligible && free.minutesLeft <= 0)));
}

/**
 * The free hour's offer where Cloud is chosen (New task's machine menu,
 * Settings): "1 hour free" before any of it is used, then what is left.
 * Nothing once it is used, or for an organization it doesn't apply to.
 */
export function freeHourOffer(summary: CloudBillingSummary | undefined): string | undefined {
	const free = freeHourRunning(summary);
	if (!free) return undefined;
	return free.minutesUsed === 0 ? freeHourTotalLabel(free.minutesTotal) : freeHourLeftLabel(free.minutesLeft);
}

/**
 * The free hour said where a new person starts (an empty project list),
 * while none of it is used: "Your first hour in Orchestrator Cloud is free."
 */
export function freeHourPitch(summary: CloudBillingSummary | undefined): string | undefined {
	const free = freeHourRunning(summary);
	if (!free || free.minutesUsed > 0) return undefined;
	const length = free.minutesTotal % 60 === 0
		? (free.minutesTotal === 60 ? "first hour" : `first ${free.minutesTotal / 60} hours`)
		: `first ${free.minutesTotal} minutes`;
	return `Your ${length} in Orchestrator Cloud ${free.minutesTotal === 60 ? "is" : "are"} free.`;
}

/** "1 hour free", or "90 min free" for an allowance that isn't a whole hour. */
export function freeHourTotalLabel(minutesTotal: number): string {
	if (minutesTotal % 60 === 0) {
		const hours = minutesTotal / 60;
		return `${hours} ${hours === 1 ? "hour" : "hours"} free`;
	}
	return `${minutesTotal} min free`;
}

/** "Free hour · 41 min left", as the desktop's session chip reads. */
export function freeHourLeftLabel(minutesLeft: number): string {
	return `Free hour · ${minutesLeft} min left`;
}

/** "41 free min left": the same, short enough for a session's title bar beside its project. */
export function freeHourShortLabel(minutesLeft: number): string {
	return `${minutesLeft} free min left`;
}

function freeHourMeter(free: CloudFreeHour): PlanMeter {
	const fraction = free.minutesTotal > 0 ? Math.min(1, free.minutesUsed / free.minutesTotal) : 0;
	return {
		key: "freeHour",
		label: "Free hour",
		value: `${free.minutesLeft} min left`,
		fraction,
		severity: fraction >= 1 ? "critical" : fraction >= 0.8 ? "warn" : "normal",
	};
}

/**
 * What Free includes, beside its name: no cloud agents, or only Coder where
 * the organization runs that free (its own Coder, or the coder capability).
 */
export function freePlanSummary(offering: Pick<CloudOffering, "customCoder" | "providers"> | undefined): string {
	return runsOwnCoder(offering) ? "Coder only" : "No cloud agents";
}

/** A refusal's headline, by the code the control plane refused with. */
export function planRefusalTitle(code: string | undefined): string {
	switch (code) {
		case "PLAN_REQUIRED": return "Cloud agents aren't on your plan";
		case FREE_HOUR_USED_CODE: return "Your free hour is used";
		case "WINDOW_LIMIT_REACHED": return "Usage limit reached";
		case "WEEKLY_LIMIT_REACHED": return "Weekly limit reached";
		case "WORKER_SLOTS_FULL": return "All running sessions in use";
		case "ORCHESTRATOR_SLOTS_FULL": return "Orchestrator already running";
		case "SESSION_LIMIT_REACHED": return "Session limit reached";
		case CREDITS_REQUIRED_CODE: return "Not enough usage credits";
		default: return "Your plan";
	}
}

/** Session-minutes as hours, one decimal and none when whole: 252 → "4.2", 360 → "6". */
export function formatPlanHours(minutes: number): string {
	const hours = Math.round((minutes / 60) * 10) / 10;
	return Number.isInteger(hours) ? String(hours) : hours.toFixed(1);
}

export function planName(plan: string): string {
	const trimmed = plan.trim();
	return trimmed ? trimmed.charAt(0).toUpperCase() + trimmed.slice(1) : "Plan";
}

/** Every running session the plan allows; a plan from before running caps runs them all. */
function runningSlots(limits: CloudPlanLimits): number {
	return limits.maxRunningSandboxes && limits.maxRunningSandboxes > 0 ? limits.maxRunningSandboxes : limits.maxActiveSandboxes;
}

function meter(key: PlanMeter["key"], label: string, used: number, limit: number, detail: string | undefined): PlanMeter {
	const fraction = limit > 0 ? Math.min(1, used / limit) : 0;
	return {
		key,
		label,
		value: `${formatPlanHours(used)} of ${formatPlanHours(limit)} h`,
		fraction,
		severity: fraction >= 1 ? "critical" : fraction >= 0.8 ? "warn" : "normal",
		...(detail ? { detail } : {}),
	};
}

function windowLabel(hours: number): string {
	return hours === 1 ? "Last hour" : `Last ${hours} hours`;
}

function spent(used: number, limit: number, resetsAt: string | undefined, now: number): boolean {
	if (limit <= 0 || used < limit) return false;
	const at = resetsAt ? Date.parse(resetsAt) : NaN;
	return !Number.isFinite(at) || at > now;
}

function withReset(message: string, reset: string | undefined): string {
	return reset ? `${message} ${reset}.` : message;
}

/** A short window's reset, counted down: "Resets in 2 h 10 m". */
function resetIn(iso: string | undefined, now: number): string | undefined {
	const at = iso ? Date.parse(iso) : NaN;
	if (!Number.isFinite(at)) return undefined;
	const ms = at - now;
	if (ms <= 0) return "Resets any moment now";
	const total = Math.ceil(ms / 60_000);
	const hours = Math.floor(total / 60);
	const minutes = total % 60;
	return hours === 0 ? `Resets in ${minutes} m` : `Resets in ${hours} h ${minutes} m`;
}

/** The week's reset, as a day and time: "Resets Mon, 16 Nov, 10:00". */
function resetOn(iso: string | undefined, now: number): string | undefined {
	const at = iso ? Date.parse(iso) : NaN;
	if (!Number.isFinite(at)) return undefined;
	if (at <= now) return "Resets any moment now";
	return `Resets ${new Date(at).toLocaleString(undefined, { weekday: "short", day: "numeric", month: "short", hour: "numeric", minute: "2-digit" })}`;
}

function shortDay(iso: string): string {
	const at = Date.parse(iso);
	return Number.isFinite(at) ? new Date(at).toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" }) : iso;
}
