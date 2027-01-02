/**
 * The signed-in org's session hours per local day
 * (GET /orgs/{orgId}/billing/usage/daily), for the Usage page's plan chart.
 */

import { useQuery } from "@tanstack/react-query";
import { useCloudSession } from "../lib/cloud-session";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { localTimeZone } from "./useUsageReport";

export const cloudDailyUsageQueryKey = ["cloud-daily-usage"] as const;

export function useCloudDailyUsage(orgId: string, days: number, enabled: boolean) {
	const { client, ready, baseUrl, userId } = useCloudCp(enabled);
	const timeZone = localTimeZone();
	const scope = [...cloudDailyUsageQueryKey, baseUrl, userId, orgId, timeZone];
	return useQuery({
		queryKey: [...scope, days],
		enabled: ready && enabled && orgId !== "",
		queryFn: ({ signal }) => client.getDailyBillingUsage(orgId, { days, timeZone }, { signal }),
		staleTime: 60_000,
		refetchInterval: 5 * 60_000,
		// Switching 7 and 30 days keeps the bars on screen while the other loads.
		placeholderData: (previous, previousQuery) =>
			scope.every((part, index) => previousQuery?.queryKey[index] === part) ? previous : undefined,
	});
}

/** Whether the Usage page's Cloud view shows plan usage: signed in to an org on self-serve billing. */
export function useCloudPlanUsageAvailable(): boolean {
	const { status } = useCloudSession();
	const offering = useCloudOffering();
	return status === "authenticated" && offering.selfServeBilling;
}
