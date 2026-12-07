/**
 * The AO Cloud plan usage the Usage page's Cloud view shows: which status
 * banner applies, how full each meter is, when the weekly limit is reached at
 * the current pace, and how hours and resets read.
 */

import type { TFunction } from "i18next";
import type { CloudCpBillingSummary, CloudCpBillingUsage, CloudCpDailySessionHours, CloudCpPlanLimits } from "./cloud-cp/types";
import { runsOnCredits } from "./nudges/rules";

/** From this share of a limit on, a meter and its banner turn amber. */
export const WARN_FRACTION = 0.8;

const DAY_MS = 24 * 60 * 60_000;

/**
 * The status banner the page shows, the first that applies:
 * - payment: the subscription's payment failed;
 * - weeklyReached: the week's hours are used up, and sessions are paused until it resets;
 * - windowReached: the rolling window's hours are used up, until it resets;
 * - weeklyHigh: most of the week's hours are used;
 * - slotsFull: every running or total session slot is taken;
 * - windowHigh: most of the window's hours are used.
 * While sessions run on credits past the plan's limits, a used-up week or
 * window pauses nothing, so neither reached banner applies.
 */
export type PlanUsageBanner =
	| { kind: "payment" }
	| { kind: "weeklyReached" }
	| { kind: "windowReached" }
	| { kind: "weeklyHigh"; percent: number }
	| { kind: "slotsFull"; slots: number }
	| { kind: "windowHigh"; percent: number };

/** Banners that tell of a problem the user can't put off: they can't be dismissed. */
export function isRedBanner(banner: PlanUsageBanner): boolean {
	return banner.kind === "payment" || banner.kind === "weeklyReached" || banner.kind === "windowReached";
}

/** Whether plans apply to this org at all: self-serve billing, and not exempt. */
export function plansApply(summary: CloudCpBillingSummary): boolean {
	return summary.enabled && !summary.exempt && (summary.billingMode === undefined || summary.billingMode === "self_serve");
}

/** A payment the subscription is waiting on. */
export function paymentProblem(summary: CloudCpBillingSummary): boolean {
	const status = summary.subscriptionStatus;
	return status === "past_due" || status === "unpaid" || status === "incomplete";
}

/** How many sessions may run at once: the plan's running limit, or its total where it has none. */
export function runningSlots(limits: CloudCpPlanLimits): number {
	return limits.maxRunningSandboxes && limits.maxRunningSandboxes > 0 ? limits.maxRunningSandboxes : limits.maxActiveSandboxes;
}

/** The whole percent of a limit used, 0 to 100. */
export function percentUsed(used: number, limit: number): number {
	if (limit <= 0) return 0;
	return Math.min(100, Math.floor((used / limit) * 100));
}

export type MeterTone = "normal" | "warn" | "full";

export function meterTone(used: number, limit: number): MeterTone {
	if (limit <= 0) return "normal";
	if (used >= limit) return "full";
	return used / limit >= WARN_FRACTION ? "warn" : "normal";
}

export function planUsageBanner(summary: CloudCpBillingSummary): PlanUsageBanner | null {
	if (!plansApply(summary)) return null;
	if (paymentProblem(summary)) return { kind: "payment" };
	const { usage, limits } = summary;
	if (!usage || !limits) return null;
	const weekly = meterTone(usage.weeklyUsedMinutes, usage.weeklyLimitMinutes);
	const window = meterTone(usage.windowUsedMinutes, usage.windowLimitMinutes);
	const onCredits = runsOnCredits(summary);
	if (weekly === "full" && !onCredits) return { kind: "weeklyReached" };
	if (window === "full" && !onCredits) return { kind: "windowReached" };
	if (weekly === "warn") return { kind: "weeklyHigh", percent: percentUsed(usage.weeklyUsedMinutes, usage.weeklyLimitMinutes) };
	const total = usage.activeOrchestrators + usage.activeWorkers;
	if (limits.maxActiveSandboxes > 0 && total >= limits.maxActiveSandboxes) return { kind: "slotsFull", slots: limits.maxActiveSandboxes };
	const running = usage.runningOrchestrators + usage.runningWorkers;
	const slots = runningSlots(limits);
	if (slots > 0 && running >= slots) return { kind: "slotsFull", slots };
	if (window === "warn") return { kind: "windowHigh", percent: percentUsed(usage.windowUsedMinutes, usage.windowLimitMinutes) };
	return null;
}

/**
 * The key an amber banner is dismissed under: it stays dismissed until the
 * limit it is about resets, then shows again if it still applies. Red banners
 * have none.
 */
export function bannerDismissKey(orgId: string, banner: PlanUsageBanner, usage: CloudCpBillingUsage | undefined): string | null {
	switch (banner.kind) {
		case "weeklyHigh":
		case "slotsFull":
			return `${orgId}:${banner.kind}:${usage?.weeklyResetsAt ?? ""}`;
		case "windowHigh":
			return `${orgId}:${banner.kind}:${usage?.windowResetsAt ?? ""}`;
		default:
			return null;
	}
}

/**
 * When the week's hours run out at the pace of the last day (yesterday and
 * today so far), or null when they don't before the week resets, or there is
 * no recent use to go by. `daily` is oldest first, today last, in local days.
 */
export function projectedWeeklyLimitAt(usage: CloudCpBillingUsage, daily: readonly CloudCpDailySessionHours[], now: Date): Date | null {
	const left = usage.weeklyLimitMinutes - usage.weeklyUsedMinutes;
	if (left <= 0 || daily.length < 2) return null;
	const recentHours = daily[daily.length - 1].sessionHours + daily[daily.length - 2].sessionHours;
	if (recentHours <= 0) return null;
	const midnight = new Date(now);
	midnight.setHours(0, 0, 0, 0);
	const span = DAY_MS + (now.getTime() - midnight.getTime());
	const at = now.getTime() + (left / (recentHours * 60)) * span;
	const resets = usage.weeklyResetsAt ? Date.parse(usage.weeklyResetsAt) : Number.NaN;
	if (Number.isFinite(resets) && at >= resets) return null;
	return new Date(at);
}

/** A local day from the control plane's YYYY-MM-DD. */
export function localDay(date: string): Date {
	const [year, month, day] = date.split("-").map(Number);
	return new Date(year, (month ?? 1) - 1, day ?? 1);
}

/** Session-minutes as hours with at most one decimal: 252 → "4.2". */
export function formatHours(minutes: number): string {
	const hours = Math.round((minutes / 60) * 10) / 10;
	return Number.isInteger(hours) ? String(hours) : hours.toFixed(1);
}

/** Time until `iso` as "in 1 h 20 m" / "in 5 m" / "now". */
export function formatRelative(iso: string, t: TFunction, now = Date.now()): string {
	const ms = new Date(iso).getTime() - now;
	if (!Number.isFinite(ms) || ms <= 0) return t("settings.billing.resetsNow");
	const totalMinutes = Math.ceil(ms / 60_000);
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours === 0) return t("settings.billing.inMinutes", { minutes });
	return t("settings.billing.inHoursMinutes", { hours, minutes });
}

/** A moment within the coming week, such as "Tue 21:57". */
export function formatWeekdayTime(value: string | Date, locale?: string): string {
	const date = typeof value === "string" ? new Date(value) : value;
	if (Number.isNaN(date.getTime())) return "";
	return date.toLocaleString(locale, { weekday: "short", hour: "2-digit", minute: "2-digit" });
}

/** A day such as "12 Jan". */
export function formatShortDay(iso: string, locale?: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	return date.toLocaleDateString(locale, { day: "numeric", month: "short" });
}

export function planName(plan: string): string {
	return plan.charAt(0).toUpperCase() + plan.slice(1);
}

/** Whether the org is on a paid plan it is entitled to. */
export function onPaidPlan(summary: CloudCpBillingSummary): boolean {
	const plan = summary.limits?.plan ?? summary.plan;
	return summary.entitled && !summary.exempt && Boolean(plan) && plan !== "free";
}

/** The plan pill: "Pro · Yearly · renews 12 Jan", "Starter · trial ends 3 Feb", "Free". */
export function planPill(summary: CloudCpBillingSummary, t: TFunction, locale?: string): string {
	if (!onPaidPlan(summary)) return t("settings.billing.planFree");
	const parts = [planName(summary.limits?.plan ?? summary.plan)];
	if (summary.billingInterval) parts.push(t(summary.billingInterval === "year" ? "settings.billing.yearly" : "settings.billing.monthly"));
	const end = summary.currentPeriodEnd ? formatShortDay(summary.currentPeriodEnd, locale) : "";
	if (paymentProblem(summary)) parts.push(t("usage.plan.paymentDue"));
	else if (summary.cancelAt) parts.push(t("usage.plan.ends", { date: formatShortDay(summary.cancelAt, locale) }));
	else if (summary.subscriptionStatus === "trialing" && end) parts.push(t("usage.plan.trialEnds", { date: end }));
	else if (end) parts.push(t("usage.plan.renews", { date: end }));
	return parts.join(" · ");
}
