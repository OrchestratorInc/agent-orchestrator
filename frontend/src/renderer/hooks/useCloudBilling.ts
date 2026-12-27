import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { isPaidBillingSummary } from "../../shared/cloud-plan";
import { noteBillingEntitlement } from "../lib/cloud-free";
import { withQueryFields } from "../lib/query-result";
import type { CloudCpBillingSummary, CloudCpPublicPlans } from "../lib/cloud-cp/types";
import { useCloudSession } from "../lib/cloud-session";
import { useCloudCp } from "./useCloudCp";
import { useCloudGate } from "./useCloudGate";
import { cloudBillingQueryKey, cloudMeQueryKey } from "../lib/cloud-offering";
import { useCloudOffering } from "./useCloudOffering";
import { orgCoderConfigQueryKey } from "./useOrgCoderConfig";
import { refreshCloudSessionLifecycle } from "./useWorkspaceQuery";
import { cloudPoll } from "../lib/cloud-poll";

export { cloudBillingQueryKey };

/**
 * The signed-in org's plan, limits and usage. Undefined while signed out or
 * loading, and never fetched for an org that is not on self-serve billing
 * (contract, billing off): those orgs have no plans to show. The fallback for
 * an older control plane reads the same cache entry to learn the billing mode,
 * but only a self-serve org polls it. refreshMs reads it again on that
 * interval while the caller is mounted (and refreshWhile, if given, holds for
 * the last summary read).
 */
export function useCloudBilling(options: { pollUntil?: number; refreshMs?: number; refreshWhile?: (summary: CloudCpBillingSummary | undefined) => boolean } = {}) {
	const { status } = useCloudSession();
	const { client, ready } = useCloudCp();
	const offering = useCloudOffering();
	const orgId = offering.org?.id ?? "";
	const query = useQuery<CloudCpBillingSummary>({
		queryKey: [...cloudBillingQueryKey, orgId],
		enabled: ready && status === "authenticated" && orgId !== "" && offering.selfServeBilling,
		queryFn: ({ signal }) => client.getBilling(orgId, { signal }),
		staleTime: 30_000,
		refetchOnWindowFocus: offering.selfServeBilling,
		// Quickly while a Checkout or Portal visit may be changing the plan; otherwise
		// as often as a caller showing live usage (the free hour's minutes) asks.
		// refreshWhile limits that to the summaries the caller can use (not a Free plan's).
		refetchInterval: (current) => {
			if (!offering.selfServeBilling) return cloudPoll(current, false);
			// The person started the Checkout or Portal visit and waits for it.
			if (options.pollUntil && Date.now() < options.pollUntil) return cloudPoll(current, 5_000, { userDriven: true });
			return cloudPoll(current, options.refreshMs && (!options.refreshWhile || options.refreshWhile(current.state.data)) ? options.refreshMs : false);
		},
	});
	// A trial or plan that just started resumes the sessions the control plane
	// paused for the free hour, and may bring the org's own Coder: read the
	// sessions, the offering and that connection again so both show at once.
	const queryClient = useQueryClient();
	const summary = query.data;
	useEffect(() => {
		if (!summary || orgId === "") return;
		noteBillingEntitlement(orgId, summary, () => {
			void refreshCloudSessionLifecycle(queryClient);
			void queryClient.invalidateQueries({ queryKey: cloudMeQueryKey });
			void queryClient.invalidateQueries({ queryKey: orgCoderConfigQueryKey });
		});
	}, [orgId, queryClient, summary]);
	return withQueryFields(query, { orgId, offering });
}

/** Query key of the signed-out plans read; the control plane's URL follows it. */
export const publicPlansQueryKey = ["cloud-public-plans"] as const;

/**
 * The deployment's plans and prices for someone not signed in (GET
 * /public/plans, which needs no token). It names no org: once signed in,
 * useCloudBilling's summary decides what the org can buy.
 */
export function usePublicPlans(enabled: boolean) {
	const { client, baseUrl } = useCloudCp();
	const { cloudEnabled } = useCloudGate();
	return useQuery<CloudCpPublicPlans>({
		queryKey: [...publicPlansQueryKey, baseUrl],
		enabled: enabled && cloudEnabled && baseUrl !== "",
		queryFn: ({ signal }) => client.getPublicPlans({ signal }),
		staleTime: 5 * 60_000,
		retry: false,
		refetchOnWindowFocus: false,
	});
}

/** The paid plan to show beside the user's name, or null for none. */
export function paidPlanBadge(summary: CloudCpBillingSummary | undefined): string | null {
	if (!summary || !isPaidBillingSummary(summary)) return null;
	const plan = summary.limits?.plan ?? summary.plan;
	return plan.charAt(0).toUpperCase() + plan.slice(1);
}
