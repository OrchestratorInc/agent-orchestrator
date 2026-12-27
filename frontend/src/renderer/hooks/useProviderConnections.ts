/**
 * Lists the signed-in user's coding-agent connections (GET /me/providers).
 * Cloud agent credentials are personal: each user logs in to their harnesses
 * from the Harnesses settings page, and the connection runs their cloud
 * sessions in every org they belong to.
 */

import { useQuery, type QueryClient } from "@tanstack/react-query";
import type { CloudCpProviderConnection } from "../lib/cloud-cp";
import { CLOUD_AGENT_PROVIDERS } from "../lib/cloud-agents";
import { useCloudCp } from "./useCloudCp";

export const providerConnectionsQueryKey = ["cloud-provider-connections"] as const;

export const providerConnectionsKey = (baseUrl: string, userId: string) =>
	[...providerConnectionsQueryKey, baseUrl, userId] as const;

export async function invalidateProviderConnections(client: QueryClient, baseUrl: string, userId: string) {
	await client.resetQueries({ queryKey: providerConnectionsKey(baseUrl, userId), exact: true });
}

export function useProviderConnections(enabled = true) {
	const { client, ready, baseUrl, userId } = useCloudCp(enabled, { bindAccount: true });
	return useQuery({
		queryKey: providerConnectionsKey(baseUrl, userId),
		enabled: ready && enabled,
		staleTime: 60_000,
		refetchOnReconnect: "always",
		queryFn: async ({ signal }): Promise<CloudCpProviderConnection[]> =>
			(await client.listUserProviderConnections({ signal })).providerConnections,
	});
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
