import type { QueryClient, QueryFilters } from "@tanstack/react-query";
import { LOCAL_HOST, type HostId } from "./hosts";

export const agentAccountsQueryKey = ["agent-accounts"] as const;
export const remoteHost = (hostId?: HostId) => (hostId && hostId !== LOCAL_HOST ? hostId : undefined);
export const agentAccountsQueryKeyFor = (hostId?: HostId) => {
	const host = remoteHost(hostId);
	return host ? [...agentAccountsQueryKey, "host", host] : agentAccountsQueryKey;
};

export async function refreshAccountQueries(client: QueryClient, filters: QueryFilters) {
	await client.cancelQueries(filters);
	await client.invalidateQueries(filters, { cancelRefetch: false });
}
