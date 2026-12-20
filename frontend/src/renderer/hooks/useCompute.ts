/**
 * The org's bring-your-own compute: the providers it may connect
 * (GET /orgs/{orgId}/compute/providers) and its own connections
 * (GET /orgs/{orgId}/compute/connections). Both read only while the offering
 * lists byo_compute, so an org without it never asks; a connection's secrets
 * are never returned. The connection list is read again every few seconds
 * while an account is being prepared, so its progress shows without a reload.
 */

import { useQuery } from "@tanstack/react-query";
import type { CloudCpComputeConnection, CloudCpComputeProvider } from "../lib/cloud-cp";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { useCloudOrg } from "./useCloudOrg";
import { cloudPoll } from "../lib/cloud-poll";

export const computeProvidersQueryKey = ["cloud-compute-providers"] as const;
export const computeConnectionsQueryKey = ["cloud-compute-connections"] as const;

/** How often the list is read while an account is being prepared. */
export const COMPUTE_PREPARE_POLL_MS = 3_000;

/**
 * How often the connection list is read again: every few seconds while an
 * account that cannot run sessions yet is being prepared, so its progress
 * shows. A connection that can run sessions already (usable) is not waited
 * on: the control plane prepares such accounts again on its own whenever a
 * new worker image is published, for up to its 45-minute job limit, and
 * every window with the list mounted (New Task, a session's badge) would
 * otherwise poll all that time.
 */
export function computeConnectionsPollInterval(connections: readonly Pick<CloudCpComputeConnection, "prepare" | "usable">[] | undefined): number | false {
	return connections?.some((connection) => connection.prepare.state === "running" && connection.usable !== true) ? COMPUTE_PREPARE_POLL_MS : false;
}

function useComputeScope(enabled: boolean) {
	const { client, ready, baseUrl } = useCloudCp(enabled);
	const { org } = useCloudOrg(enabled);
	const offering = useCloudOffering(enabled);
	const orgId = org?.id ?? "";
	return { client, baseUrl, orgId, enabled: enabled && ready && offering.byoCompute && orgId !== "" };
}

export function useComputeProviders(enabled = true) {
	const scope = useComputeScope(enabled);
	return useQuery<CloudCpComputeProvider[]>({
		queryKey: [...computeProvidersQueryKey, scope.baseUrl, scope.orgId],
		enabled: scope.enabled,
		staleTime: 5 * 60_000,
		retry: 1,
		queryFn: async ({ signal }): Promise<CloudCpComputeProvider[]> =>
			(await scope.client.listComputeProviders(scope.orgId, { signal })).providers,
	});
}

export function useComputeConnections(enabled = true) {
	const scope = useComputeScope(enabled);
	return useQuery<CloudCpComputeConnection[]>({
		queryKey: [...computeConnectionsQueryKey, scope.baseUrl, scope.orgId],
		enabled: scope.enabled,
		staleTime: 30_000,
		retry: 1,
		queryFn: async ({ signal }): Promise<CloudCpComputeConnection[]> =>
			(await scope.client.listComputeConnections(scope.orgId, { signal })).connections,
		// An admin who started a prepare waits on it. Often they wait in the
		// provider's console with the app behind it: then it is read as they come back.
		refetchInterval: (query) => cloudPoll(query, computeConnectionsPollInterval(query.state.data), { userDriven: true }),
	});
}
