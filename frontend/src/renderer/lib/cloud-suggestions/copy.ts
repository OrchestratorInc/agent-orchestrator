// The words a suggestion shows, built from its structured reason and the
// account's plan. Pure, so every variant is unit-tested.

import type { TFunction } from "i18next";
import { AGENT_REQUESTED } from "./rules/agent-requested";
import { LID_CLOSED } from "./rules/lid-closed";
import { LONG_TASK_LOW_BATTERY } from "./rules/long-task-low-battery";
import { PARALLEL_SESSIONS } from "./rules/parallel-sessions";
import type { CloudSuggestion, EntitlementSignal } from "./types";

export interface SuggestionCopy {
	title: string;
	reason: string;
	/** The free-hour or price line; empty when there is nothing to say (already on a plan, or signed out). */
	price: string;
	accept: string;
	/** "Run on this Mac" or "Not now"; empty where the surface has no dismiss. */
	dismiss: string;
	/** "Don't suggest for N days"; empty where the surface has no snooze or snoozing is off. */
	snooze: string;
}

/** Stripe's zero-decimal currencies, whose amounts are whole units rather than hundredths. */
const ZERO_DECIMAL_CURRENCIES = new Set(["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "vnd", "vuv", "xaf", "xof", "xpf"]);

/** A Stripe amount in the currency's smallest unit, as money: 2000 usd is $20. */
export function formatPlanPrice(minorUnits: number, currency: string, locale?: string): string {
	const scale = ZERO_DECIMAL_CURRENCIES.has(currency.toLowerCase()) ? 1 : 100;
	const units = minorUnits / scale;
	try {
		return new Intl.NumberFormat(locale, { style: "currency", currency: currency.toUpperCase(), maximumFractionDigits: minorUnits % scale === 0 ? 0 : 2 }).format(units);
	} catch {
		return `${scale === 1 ? String(units) : units.toFixed(2)} ${currency.toUpperCase()}`;
	}
}

function planName(name: string): string {
	return name ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}

/** The line under a suggestion that says what cloud costs this person now. */
export function priceLine(entitlement: EntitlementSignal | undefined, t: TFunction, locale?: string): string {
	if (!entitlement || entitlement.entitled) return "";
	const offer = entitlement.planOffer;
	const plan = offer && offer.unitAmount !== undefined && offer.currency
		? t(offer.interval === "year" ? "cloudSuggest.price.planYear" : "cloudSuggest.price.plan", { plan: planName(offer.name), price: formatPlanPrice(offer.unitAmount, offer.currency, locale) })
		: offer
			? planName(offer.name)
			: "";
	const free = entitlement.freeCloud;
	if (free?.enabled && free.eligible && !free.exhausted && free.minutesLeft > 0) {
		const freeText = free.minutesLeft >= free.minutesTotal && free.minutesTotal === 60
			? t("cloudSuggest.price.firstHourFree")
			: t("cloudSuggest.price.minutesFree", { count: free.minutesLeft });
		return plan ? t("cloudSuggest.price.freeThenPlan", { free: freeText, plan }) : freeText;
	}
	if (!plan) return "";
	return offer?.trialDays ? t("cloudSuggest.price.trialThenPlan", { days: offer.trialDays, plan }) : plan;
}

function strainReason(suggestion: CloudSuggestion, t: TFunction): string {
	const { memoryUsedPct, onBattery } = suggestion.reason;
	if (memoryUsedPct !== undefined && onBattery) return t("cloudSuggest.reason.memoryAndBattery", { pct: memoryUsedPct });
	if (memoryUsedPct !== undefined) return t("cloudSuggest.reason.memory", { pct: memoryUsedPct });
	if (onBattery) return t("cloudSuggest.reason.battery");
	return "";
}

export function suggestionCopy(
	suggestion: CloudSuggestion,
	options: { entitlement?: EntitlementSignal; snoozeDays: number; t: TFunction; locale?: string },
): SuggestionCopy {
	const { t, snoozeDays } = options;
	const count = suggestion.workers ?? suggestion.targetSessionIds.length;
	const price = priceLine(options.entitlement, t, options.locale);
	const snooze = snoozeDays > 0 ? t("cloudSuggest.snooze", { count: snoozeDays }) : "";
	switch (suggestion.ruleId) {
		case LONG_TASK_LOW_BATTERY:
			return {
				title: t("cloudSuggest.longTask.title"),
				reason: t("cloudSuggest.longTask.reason", { pct: suggestion.reason.batteryPct ?? 0, minutes: suggestion.reason.runMinutes ?? 0 }),
				price,
				accept: t("cloudSuggest.continueInCloud"),
				dismiss: t("cloudSuggest.notNow"),
				snooze: "",
			};
		case PARALLEL_SESSIONS:
			return {
				title: t("cloudSuggest.parallel.title", { count: suggestion.reason.runningSessions ?? count }),
				reason: t("cloudSuggest.parallel.reason", { count }),
				price,
				accept: t("cloudSuggest.moveN", { count }),
				// The banner's Not now quiets every suggestion for snoozeDays.
				dismiss: "",
				snooze: snoozeDays > 0 ? t("cloudSuggest.notNow") : "",
			};
		case LID_CLOSED:
			return {
				title: t("cloudSuggest.lid.title"),
				reason: t("cloudSuggest.lid.reason"),
				price: "",
				accept: t("cloudSuggest.lid.accept"),
				dismiss: "",
				snooze: "",
			};
		default: {
			const single = count === 1 && suggestion.subjectSessionId !== undefined && suggestion.targetSessionIds[0] === suggestion.subjectSessionId;
			const strain = strainReason(suggestion, t);
			const agent = suggestion.ruleId === AGENT_REQUESTED ? suggestion.reason.agentText ?? "" : "";
			const lead = suggestion.ruleId === AGENT_REQUESTED ? agent || strain : strain;
			const benefit = single ? t("cloudSuggest.plan.benefitOne") : t("cloudSuggest.plan.benefit");
			return {
				title: single ? t("cloudSuggest.plan.titleOne") : t("cloudSuggest.plan.title", { count }),
				reason: lead ? `${lead} ${benefit}` : benefit,
				price,
				accept: single ? t("cloudSuggest.continueInCloud") : t("cloudSuggest.plan.accept", { count }),
				dismiss: t("cloudSuggest.plan.dismiss"),
				snooze,
			};
		}
	}
}
