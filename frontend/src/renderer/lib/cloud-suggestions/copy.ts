// The words a suggestion shows, built from what it would move and the
// account's plan. Pure, so every variant is unit-tested.

import type { TFunction } from "i18next";
import { formatMoney } from "../cloud-billing-format";
import { freeCloudRunning } from "../cloud-free";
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
	// One line for every rule: how many it moves, or, with none ticked, how many to check first.
	const reason = count > 0 ? t("cloudSuggest.moveCount", { count }) : t("cloudSuggest.checkCount", { count: review });
	const price = priceLine(options.entitlement, t);
	switch (suggestion.ruleId) {
		case LONG_TASK_LOW_BATTERY:
			return {
				title: t("cloudSuggest.longTask.title"),
				reason,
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
				reason,
				price,
				accept: choose || t("cloudSuggest.move"),
				// The banner's Not now quiets every suggestion for snoozeDays.
				dismiss: "",
				snooze: snoozeDays > 0 ? t("cloudSuggest.notNow") : "",
			};
		case LID_CLOSED:
			return {
				title: t("cloudSuggest.lid.title"),
				reason,
				price: "",
				accept: choose || t("cloudSuggest.lid.accept"),
				dismiss: "",
				snooze: "",
			};
		default: {
			const single = offered === 1 && suggestion.subjectSessionId !== undefined && suggestion.targetSessionIds[0] === suggestion.subjectSessionId;
			const planned = count || offered;
			return {
				title: single ? t("cloudSuggest.plan.titleOne") : t("cloudSuggest.plan.title", { count: planned }),
				reason,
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
