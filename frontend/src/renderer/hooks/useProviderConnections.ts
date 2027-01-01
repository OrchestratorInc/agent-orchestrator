/**
 * Lists the signed-in user's coding-agent connections (GET /me/providers).
 * Cloud agent credentials are personal: each user logs in to their harnesses
 * from the Harnesses settings page, and the connection runs their cloud
 * sessions in every org they belong to.
 */

import { queryOptions, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { CloudCpError, type CloudCpClient, type CloudCpProviderConnection } from "../lib/cloud-cp";
import { CLOUD_AGENT_PROVIDERS } from "../lib/cloud-agents";
import { useCloudCp } from "./useCloudCp";

export const providerConnectionsQueryKey = ["cloud-provider-connections"] as const;

export const providerConnectionsKey = (baseUrl: string, userId: string) =>
	[...providerConnectionsQueryKey, baseUrl, userId] as const;

// A failed reset must never be treated as an initial provider outage.
const requireProviderIdentity = new WeakSet<object>();

export function initialProviderOutageStatus(client: QueryClient, baseUrl: string, userId: string, result: ReturnType<typeof useProviderConnections>) {
	if (result.data || result.isFetching || !result.isError) return undefined;
	const status = result.error instanceof CloudCpError ? result.error.status : 0;
	if (status !== 0 && status !== 404 && status < 500) return undefined;
	const query = client.getQueryCache().find({ queryKey: providerConnectionsKey(baseUrl, userId) });
	return query && query.state.error === result.error && !requireProviderIdentity.has(query) ? status : undefined;
}

export async function invalidateProviderConnections(client: QueryClient, baseUrl: string, userId: string) {
	const filters = { queryKey: providerConnectionsKey(baseUrl, userId), exact: true };
	const query = client.getQueryCache().find(filters);
	if (query) requireProviderIdentity.add(query);
	await client.resetQueries(filters);
}

export function providerConnectionsOptions(client: CloudCpClient, baseUrl: string, userId: string) {
	return queryOptions({
		queryKey: providerConnectionsKey(baseUrl, userId),
		staleTime: 60_000,
		refetchOnReconnect: "always",
		queryFn: async ({ signal }): Promise<CloudCpProviderConnection[]> =>
			(await client.listUserProviderConnections({ signal })).providerConnections,
	});
}

export function useProviderConnections(enabled = true) {
	const { client, ready, baseUrl, userId } = useCloudCp(enabled, { bindAccount: true });
	const cache = useQueryClient();
	const result = useQuery({
		...providerConnectionsOptions(client, baseUrl, userId),
		enabled: ready && enabled,
		retry: cache.getDefaultOptions().queries?.retry ?? ((count, error) =>
			count < 3 && !(error instanceof CloudCpError && error.status === 404)),
	});
	useEffect(() => {
		if (!result.data) return;
		const query = cache.getQueryCache().find({ queryKey: providerConnectionsKey(baseUrl, userId) });
		if (query) requireProviderIdentity.add(query);
	}, [cache, baseUrl, userId, result.data]);
	return result;
}

/**
 * True when at least one coding-agent connection the control plane validated
 * exists. The personal list also holds non-agent credentials (a GitHub token),
 * which do not count.
 */
export function hasValidAgentConnection(connections: CloudCpProviderConnection[] | undefined): boolean {
	return (connections ?? []).some(
		(connection) =>
			connection.validationState === "valid" &&
			(CLOUD_AGENT_PROVIDERS as readonly string[]).includes(connection.provider),
	);
}
