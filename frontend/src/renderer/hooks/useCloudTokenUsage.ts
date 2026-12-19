/**
 * The Usage page's Cloud view: the model tokens the signed-in user's Cloud
 * coding-agent accounts used, as the same report the Local view shows. The
 * control plane counts the usage each model response reports as its proxy
 * forwards it, per session and model by the hour
 * (GET /me/token-usage/hours); the daemon prices and buckets those hours
 * with the same prices and periods as local usage
 * (POST /api/v1/usage/report/cloud).
 */

import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import type { CloudCpTokenUsageHour } from "../lib/cloud-cp/types";
import { useCloudSession } from "../lib/cloud-session";
import type { UsageReport } from "../lib/usage-report";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { localTimeZone } from "./useUsageReport";

export const cloudTokenUsageQueryKey = ["cloud-token-usage"] as const;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * The hours to read for a report `days` long, `offset` windows back: a day
 * wider on each side than the report, so the report's local days are
 * covered in any time zone. The daemon leaves out the hours outside them.
 * An hour counts where it starts: in the report when its start is inside it,
 * in the period its start falls in. Rows are whole UTC hours, so in a zone
 * whose offset is not whole hours (+05:30) an hour that crosses a local
 * midnight counts in full on the day it started.
 */
export function cloudTokenUsageWindow(days: number, offset: number, now: Date): { since: string; until: string } {
	const hourEnd = Math.ceil(now.getTime() / HOUR_MS) * HOUR_MS;
	const until = hourEnd - offset * days * DAY_MS + DAY_MS;
	return { since: new Date(until - (days + 2) * DAY_MS).toISOString(), until: new Date(until).toISOString() };
}

/** Whether the Cloud view applies: signed in, on a control plane with agent accounts. */
export function useCloudTokenUsageAvailable(): boolean {
	const { status } = useCloudSession();
	const offering = useCloudOffering();
	return status === "authenticated" && offering.agentAccounts;
}

export interface CloudUsage {
	report: UsageReport;
	/** Each Cloud project's name, by id, for the report's project breakdown. */
	projectNames: ReadonlyMap<string, string>;
	/** Model responses in the report's window that did not report their usage, so their tokens are not counted. */
	requestsWithoutUsage: number;
}

/** The control plane's hourly rows as the daemon's Cloud report reads them. */
export function cloudReportHours(hours: readonly CloudCpTokenUsageHour[]) {
	return hours.map((hour) => ({
		hour: hour.hour,
		sessionId: hour.sessionId,
		sessionTitle: hour.sessionTitle,
		// The session's agent now, for its row in the Session breakdown; the
		// usage itself is counted under agent, the one whose account made the
		// requests (a review's reviewer, the agent before a switch).
		harness: hour.harness || hour.agent,
		agent: hour.agent,
		projectId: hour.projectId,
		upstream: hour.upstream,
		model: hour.model,
		requests: hour.requests,
		inputTokens: hour.inputTokens,
		cacheCreationInputTokens: hour.cacheCreationInputTokens,
		cacheReadInputTokens: hour.cacheReadInputTokens,
		outputTokens: hour.outputTokens,
	}));
}

export function useCloudTokenUsage(days: number, offset: number, enabled: boolean, now: Date) {
	const { client, ready, baseUrl, userId } = useCloudCp(enabled);
	const timeZone = localTimeZone();
	const window = cloudTokenUsageWindow(days, offset, now);
	return useQuery({
		// Usage belongs to one person on one control plane: both are in the key,
		// so another sign-in never reads this one's cached usage.
		queryKey: [...cloudTokenUsageQueryKey, baseUrl, userId, days, offset, timeZone, window.since, window.until],
		enabled: ready && enabled,
		queryFn: async ({ signal }): Promise<CloudUsage> => {
			const { tokenUsageHours } = await client.listTokenUsageHours(window, { signal });
			const { data, error } = await apiClient.POST("/api/v1/usage/report/cloud", {
				body: { days, offset, timeZone, hours: cloudReportHours(tokenUsageHours) },
				signal,
			});
			if (error) throw apiErrorException(error);
			const projectNames = new Map<string, string>();
			let requestsWithoutUsage = 0;
			const since = Date.parse(data.since);
			const until = Date.parse(data.until);
			for (const hour of tokenUsageHours) {
				if (hour.projectId && hour.projectName) projectNames.set(hour.projectId, hour.projectName);
				const at = Date.parse(hour.hour);
				if (at >= since && at < until) requestsWithoutUsage += hour.requestsWithoutUsage;
			}
			return { report: data as UsageReport, projectNames, requestsWithoutUsage };
		},
		// The previous window stays on screen while the next loads, only for
		// the same person and control plane.
		placeholderData: (previous, previousQuery) =>
			previousQuery?.queryKey[1] === baseUrl && previousQuery?.queryKey[2] === userId ? previous : undefined,
		refetchInterval: 60_000,
	});
}
