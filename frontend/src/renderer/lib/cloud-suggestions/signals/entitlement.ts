import { FREE_CLOUD_TRIAL_PLAN, type PublicFreeCloudOffer } from "../../cloud-free";
import type { CloudCpPlanOffer } from "../../cloud-cp/types";
import type { EntitlementSignal, FreeCloudSignal, PlanOfferSignal } from "../types";
import { defineSignal } from "./environment";

function planOffer(plans: readonly CloudCpPlanOffer[] | undefined): PlanOfferSignal | undefined {
	if (!plans || plans.length === 0) return undefined;
	const plan = plans.find((candidate) => candidate.name.toLowerCase() === FREE_CLOUD_TRIAL_PLAN) ?? plans[0];
	const offer: PlanOfferSignal = { name: plan.name };
	if (plan.unitAmount !== undefined) offer.unitAmount = plan.unitAmount;
	if (plan.currency) offer.currency = plan.currency;
	if (plan.interval) offer.interval = plan.interval;
	if (plan.trialDays !== undefined) offer.trialDays = plan.trialDays;
	return offer;
}

/**
 * Signed out, the deployment's public offer stands in for the allowance, as
 * the onboarding and Add Project badges do: a first hour is on offer until an
 * account says otherwise.
 */
function signedOutFreeCloud(offer: PublicFreeCloudOffer | undefined): FreeCloudSignal | null {
	if (!offer?.enabled || offer.minutesTotal <= 0) return null;
	return { enabled: true, eligible: true, minutesTotal: offer.minutesTotal, minutesUsed: 0, minutesLeft: offer.minutesTotal, exhausted: false, idlePauseMinutes: 0 };
}

/** The org's plan, the plan on offer and its free cloud allowance (billing and useFreeCloud). */
export const entitlementSignal = defineSignal({
	id: "entitlement",
	source: "cloud",
	freshnessMs: 0,
	read(env) {
		const billing = env.cloud.billing;
		const freeCloud = env.cloud.signedIn ? env.cloud.freeCloud : signedOutFreeCloud(env.cloud.publicFreeCloud);
		const entitlement: EntitlementSignal = { entitled: billing?.entitled === true, freeCloud };
		if (billing?.billingMode) entitlement.billingMode = billing.billingMode;
		const offer = planOffer(billing?.plans);
		if (offer) entitlement.planOffer = offer;
		return entitlement;
	},
});
