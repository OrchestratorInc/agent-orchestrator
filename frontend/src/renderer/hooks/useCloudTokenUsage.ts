/**
 * The model tokens the signed-in user's Cloud coding-agent accounts used
 * (GET /me/agent-accounts/token-usage), for the Usage page's Cloud view. The
 * control plane counts the usage each model response reports as its proxy
 * forwards it, by the hour, so the window here is whole hours.
 */

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import type { CloudCpAgentAccountTokenUsageResponse } from "../lib/cloud-cp";
import { useCloudSession } from "../lib/cloud-session";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";

export const cloudTokenUsageQueryKey = ["cloud-token-usage"] as const;

const HOUR_MS = 3_600_000;

/** The window `days` long ending `offset` windows before the current hour ends. */
export function cloudTokenUsageWindow(days: number, offset: number, now: Date): { since: string; until: string } {
	const hourEnd = Math.ceil(now.getTime() / HOUR_MS) * HOUR_MS;
	const until = hourEnd - offset * days * 24 * HOUR_MS;
	return { since: new Date(until - days * 24 * HOUR_MS).toISOString(), until: new Date(until).toISOString() };
}

/** Whether the Cloud view applies: signed in, on a control plane with agent accounts. */
export function useCloudTokenUsageAvailable(): boolean {
	const { status } = useCloudSession();
	const offering = useCloudOffering();
	return status === "authenticated" && offering.agentAccounts;
}

export function useCloudTokenUsage(days: number, offset: number, enabled: boolean, now: Date) {
	const { client, ready } = useCloudCp(enabled);
	const window = cloudTokenUsageWindow(days, offset, now);
	return useQuery({
		queryKey: [...cloudTokenUsageQueryKey, window.since, window.until],
		enabled: ready && enabled,
		queryFn: ({ signal }): Promise<CloudCpAgentAccountTokenUsageResponse> => client.getAgentAccountTokenUsage(window, { signal }),
		placeholderData: keepPreviousData,
		refetchInterval: 60_000,
	});
}
