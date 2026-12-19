// The words a suggestion shows, built from its structured reason and the
// account's plan. Pure, so every variant is unit-tested.

import type { TFunction } from "i18next";
import { formatMoney } from "../cloud-billing-format";
import { freeCloudRunning } from "../cloud-free";
import { AGENT_REQUESTED } from "./rules/agent-requested";
import { LID_CLOSED } from "./rules/lid-closed";
import { LONG_TASK_LOW_BATTERY } from "./rules/long-task-low-battery";
import { PARALLEL_SESSIONS } from "./rules/parallel-sessions";
import type { CloudSuggestion, EntitlementSignal } from "./types";
import { preselectedTargets } from "./gates";

export interface SuggestionCopy {
	title: string;
	reason: string;
	/** The free-hour or price line; empty when there is nothing to say (already on a plan, or no offer known). Signed out it names the public free hour. */
	price: string;
	accept: string;
	/** "Run on this Mac" (this computer off macOS) or "Not now"; empty where the surface has no dismiss. */
	dismiss: string;
	/** "Not now" on the session list banner, which quiets every suggestion for snoozeDays; empty elsewhere or when snoozing is off. */
	snooze: string;
}

/** How many sessions a suggestion names before "and N more". */
export const NAMED_TARGETS = 3;

/**
 * "Moves: Fix login, Billing export and 2 more": the sessions a suggestion
 * moves, by name; with review, the ones it leaves for the person to tick
 * ("Check first: Docs"). Empty without names.
 */
export function targetsLine(names: readonly string[], t: TFunction, review = false): string {
	const named = names.map((name) => name.trim()).filter(Boolean);
	if (named.length === 0) return "";
	const list = named.slice(0, NAMED_TARGETS).join(t("cloudSuggest.targets.separator"));
	if (review) {
		return named.length > NAMED_TARGETS
			? t("cloudSuggest.targets.reviewMore", { names: list, extra: named.length - NAMED_TARGETS })
			: t("cloudSuggest.targets.review", { names: list });
	}
	return named.length > NAMED_TARGETS
		? t("cloudSuggest.targets.listMore", { names: list, extra: named.length - NAMED_TARGETS })
		: t("cloudSuggest.targets.list", { names: list });
}

function planName(name: string): string {
	return name ? name.charAt(0).toUpperCase() + name.slice(1) : name;
}

/** The line under a suggestion that says what cloud costs this person now. */
export function priceLine(entitlement: EntitlementSignal | undefined, t: TFunction): string {
	if (!entitlement || entitlement.entitled) return "";
	const offer = entitlement.planOffer;
	const plan = offer && offer.unitAmount !== undefined && offer.currency
		? t(offer.interval === "year" ? "cloudSuggest.price.planYear" : "cloudSuggest.price.plan", { plan: planName(offer.name), price: formatMoney(offer.unitAmount, offer.currency) })
		: offer
			? planName(offer.name)
			: "";
	const free = entitlement.freeCloud;
	if (freeCloudRunning(free)) {
		const freeText = free.minutesLeft >= free.minutesTotal && free.minutesTotal === 60
			? t("cloudSuggest.price.firstHourFree")
			: t("cloudSuggest.price.minutesFree", { count: free.minutesLeft });
		return plan ? t("cloudSuggest.price.freeThenPlan", { free: freeText, plan }) : freeText;
	}
	if (!plan) return "";
	return offer?.trialDays ? t("cloudSuggest.price.trialThenPlan", { days: offer.trialDays, plan }) : plan;
}

function strainReason(suggestion: CloudSuggestion, t: TFunction, mac: boolean): string {
	const { memoryUsedPct, onBattery } = suggestion.reason;
	if (memoryUsedPct !== undefined && onBattery) return mac ? t("cloudSuggest.reason.memoryAndBattery.mac", { pct: memoryUsedPct }) : t("cloudSuggest.reason.memoryAndBattery.other", { pct: memoryUsedPct });
	if (memoryUsedPct !== undefined) return mac ? t("cloudSuggest.reason.memory.mac", { pct: memoryUsedPct }) : t("cloudSuggest.reason.memory.other", { pct: memoryUsedPct });
	if (onBattery) return mac ? t("cloudSuggest.reason.battery.mac") : t("cloudSuggest.reason.battery.other");
	return "";
}

/**
 * The words of one suggestion. mac says "this Mac" where other platforms say
 * "this computer" (the lid-closed row only exists on macOS).
 */
export function suggestionCopy(
	suggestion: CloudSuggestion,
	options: { entitlement?: EntitlementSignal; snoozeDays: number; t: TFunction; mac: boolean },
): SuggestionCopy {
	const { t, snoozeDays, mac } = options;
	const review = suggestion.targetSessionIds.length - preselectedTargets(suggestion).length;
	const offered = suggestion.workers ?? suggestion.targetSessionIds.length;
	const count = Math.max(0, offered - review);
	const choose = count === 0 ? t("cloudSuggest.review") : "";
	const price = priceLine(options.entitlement, t);
	switch (suggestion.ruleId) {
		case LONG_TASK_LOW_BATTERY:
			return {
				title: t("cloudSuggest.longTask.title"),
				reason: t("cloudSuggest.longTask.reason", { pct: suggestion.reason.batteryPct ?? 0, minutes: suggestion.reason.runMinutes ?? 0 }),
				price,
				accept: choose || t("cloudSuggest.continueInCloud"),
				dismiss: t("cloudSuggest.notNow"),
				snooze: "",
			};
		case PARALLEL_SESSIONS:
			return {
				title: mac
					? t("cloudSuggest.parallel.title.mac", { count: suggestion.reason.runningSessions ?? count })
					: t("cloudSuggest.parallel.title.other", { count: suggestion.reason.runningSessions ?? count }),
				reason: count > 0 ? t("cloudSuggest.parallel.reason", { count }) : t("cloudSuggest.parallel.reasonReview"),
				price,
				accept: choose || t("cloudSuggest.move"),
				// The banner's Not now quiets every suggestion for snoozeDays.
				dismiss: "",
				snooze: snoozeDays > 0 ? t("cloudSuggest.notNow") : "",
			};
		case LID_CLOSED:
			return {
				title: t("cloudSuggest.lid.title"),
				reason: t("cloudSuggest.lid.reason"),
				price: "",
				accept: choose || t("cloudSuggest.lid.accept"),
				dismiss: "",
				snooze: "",
			};
		default: {
			const single = offered === 1 && suggestion.subjectSessionId !== undefined && suggestion.targetSessionIds[0] === suggestion.subjectSessionId;
			const planned = count || offered;
			const strain = strainReason(suggestion, t, mac);
			const agent = suggestion.ruleId === AGENT_REQUESTED ? suggestion.reason.agentText ?? "" : "";
			const lead = suggestion.ruleId === AGENT_REQUESTED ? agent || strain : strain;
			const benefit = single ? t("cloudSuggest.plan.benefitOne") : t("cloudSuggest.plan.benefit");
			return {
				title: single ? t("cloudSuggest.plan.titleOne") : t("cloudSuggest.plan.title", { count: planned }),
				reason: lead ? `${lead} ${benefit}` : benefit,
				price,
				// The title already says how many.
				accept: choose || (single ? t("cloudSuggest.continueInCloud") : t("cloudSuggest.plan.accept")),
				dismiss: mac ? t("cloudSuggest.plan.dismiss.mac") : t("cloudSuggest.plan.dismiss.other"),
				// Two buttons, as in the terminal banner; snoozing stays with Not now and the settings switch.
				snooze: "",
			};
		}
	}
}
