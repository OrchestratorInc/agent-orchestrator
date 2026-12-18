import type { TFunction } from "i18next";

/**
 * When a window or week resets, as the nudge says it: the time alone when it
 * is today ("4:30 PM"), with the weekday within a week ("Mon 9:00 AM"),
 * else with the date ("Mon, Dec 8, 9:00 AM"). Empty when unknown.
 */
export function formatNudgeReset(iso: string | undefined, locale: string, now = Date.now()): string {
	if (!iso) return "";
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return "";
	const today = new Date(now);
	const sameDay = at.getFullYear() === today.getFullYear() && at.getMonth() === today.getMonth() && at.getDate() === today.getDate();
	const time: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit" };
	try {
		if (sameDay) return at.toLocaleTimeString(locale, time);
		if (at.getTime() - now < 6 * 24 * 60 * 60_000) return at.toLocaleString(locale, { weekday: "short", ...time });
		return at.toLocaleString(locale, { weekday: "short", month: "short", day: "numeric", ...time });
	} catch {
		return at.toLocaleString();
	}
}

/** Cloud time left, rounded so it reads naturally: "18 minutes", "1.5 hours". */
export function formatNudgeLeft(minutes: number, t: TFunction): string {
	const whole = Math.max(0, Math.round(minutes));
	if (whole < 60) return t("nudges.minutes", { count: Math.max(1, whole) });
	const hours = Math.round((whole / 60) * 10) / 10;
	return t("nudges.hours", { count: hours });
}

/** A plan's name as the app writes it: "starter" is Starter. */
export function nudgePlanName(plan: string): string {
	return plan.charAt(0).toUpperCase() + plan.slice(1);
}

/** A day such as "Dec 14", for when a plan renews. */
export function formatNudgeDay(iso: string | undefined, locale: string): string {
	if (!iso) return "";
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return "";
	try {
		return at.toLocaleDateString(locale, { month: "short", day: "numeric" });
	} catch {
		return at.toLocaleDateString();
	}
}
