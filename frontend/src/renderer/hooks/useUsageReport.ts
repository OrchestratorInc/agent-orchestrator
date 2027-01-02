import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { remoteHost } from "../lib/account-queries";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";
import { LOCAL_HOST, type HostId } from "../lib/hosts";
import type { UsageReport } from "../lib/usage-report";

const usageReportQueryKey = (hostId?: HostId) => ["usage", "report", remoteHost(hostId) ?? LOCAL_HOST] as const;

export function localTimeZone(): string {
	return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function useUsageReport(days: number, offset: number, projectId: string | undefined, enabled = true, hostId?: HostId) {
	const timeZone = localTimeZone();
	const hostKey = usageReportQueryKey(hostId);
	return useQuery({
		queryKey: [...hostKey, days, offset, timeZone, projectId ?? ""],
		queryFn: async (): Promise<UsageReport> => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/usage/report", {
				params: { query: { days, offset, tz: timeZone, ...(projectId ? { projectId } : {}) } },
			});
			if (error) throw apiErrorException(error);
			const oneOpenCode = <T extends { harness: string }>(row: T) => row.harness === "opencode" ? { ...row, harness: "opencode-v2" } : row;
			return { ...data, rows: data.rows.map(oneOpenCode), sessions: data.sessions.map(oneOpenCode) } as UsageReport;
		},
		placeholderData: (previous, query) => query?.queryKey[2] === hostKey[2] ? previous : undefined,
		refetchInterval: 60_000,
		enabled,
	});
}

export type UsagePriceOverride = components["schemas"]["UsagePriceOverride"];
export type UsagePrices = components["schemas"]["UsagePricesResponse"];
const usagePricesQueryKey = (hostId?: HostId) => ["usage", "prices", remoteHost(hostId) ?? LOCAL_HOST] as const;

export function useUsagePrices(hostId?: HostId) {
	return useQuery({
		queryKey: usagePricesQueryKey(hostId),
		queryFn: async (): Promise<UsagePrices> => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/usage/prices");
			if (error) throw apiErrorException(error);
			return data;
		},
	});
}

export function useSaveUsagePrices(hostId?: HostId) {
	const queryClient = useQueryClient();
	return async (overrides: UsagePriceOverride[]) => {
		const { data, error } = await clientForSessionHost(hostId).PUT("/api/v1/usage/prices", { body: { overrides } });
		if (error) throw apiErrorException(error);
		queryClient.setQueryData(usagePricesQueryKey(hostId), data);
		await queryClient.invalidateQueries({ queryKey: usageReportQueryKey(hostId) });
		window.setTimeout(() => void queryClient.invalidateQueries({ queryKey: usageReportQueryKey(hostId) }), 2_000);
	};
}
