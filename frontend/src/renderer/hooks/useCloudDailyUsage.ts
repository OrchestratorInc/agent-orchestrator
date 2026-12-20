/**
 * The signed-in org's session hours per local day
 * (GET /orgs/{orgId}/billing/usage/daily), for the Usage page's plan chart.
 */

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useCloudSession } from "../lib/cloud-session";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { localTimeZone } from "./useUsageReport";
import { cloudPoll } from "../lib/cloud-poll";

export const cloudDailyUsageQueryKey = ["cloud-daily-usage"] as const;

export function useCloudDailyUsage(orgId: string, days: number, enabled: boolean) {
	const { client, ready, baseUrl } = useCloudCp(enabled);
	const timeZone = localTimeZone();
	return useQuery({
		queryKey: [...cloudDailyUsageQueryKey, baseUrl, orgId, days, timeZone],
		enabled: ready && enabled && orgId !== "",
		queryFn: ({ signal }) => client.getDailyBillingUsage(orgId, { days, timeZone }, { signal }),
		staleTime: 60_000,
		refetchInterval: (query) => cloudPoll(query, 5 * 60_000),
		// Switching 7 and 30 days keeps the bars on screen while the other loads.
		placeholderData: keepPreviousData,
	});
}

/** Whether the Usage page's Cloud view shows plan usage: signed in to an org on self-serve billing. */
export function useCloudPlanUsageAvailable(): boolean {
	const { status } = useCloudSession();
	const offering = useCloudOffering();
	return status === "authenticated" && offering.selfServeBilling;
}
