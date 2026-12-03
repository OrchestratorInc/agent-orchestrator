import type { CloudCpPlanOffer } from "../../cloud-cp/types";
import type { EntitlementSignal, PlanOfferSignal } from "../types";
import { defineSignal } from "./environment";

/** The plan the app recommends first, when the server offers it. */
const RECOMMENDED_PLAN = "starter";

function planOffer(plans: readonly CloudCpPlanOffer[] | undefined): PlanOfferSignal | undefined {
	if (!plans || plans.length === 0) return undefined;
	const plan = plans.find((candidate) => candidate.name.toLowerCase() === RECOMMENDED_PLAN) ?? plans[0];
	const offer: PlanOfferSignal = { name: plan.name };
	if (plan.unitAmount !== undefined) offer.unitAmount = plan.unitAmount;
	if (plan.currency) offer.currency = plan.currency;
	if (plan.interval) offer.interval = plan.interval;
	if (plan.trialDays !== undefined) offer.trialDays = plan.trialDays;
	return offer;
}

/** The org's plan, the plan on offer and its free cloud allowance (billing and useFreeCloud). */
export const entitlementSignal = defineSignal({
	id: "entitlement",
	source: "cloud",
	freshnessMs: 0,
	read(env) {
		const billing = env.cloud.billing;
		const entitlement: EntitlementSignal = { entitled: billing?.entitled === true, freeCloud: env.cloud.freeCloud };
		if (billing?.billingMode) entitlement.billingMode = billing.billingMode;
		const offer = planOffer(billing?.plans);
		if (offer) entitlement.planOffer = offer;
		return entitlement;
	},
});
