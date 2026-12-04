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
import { computeConnectionReady } from "../lib/compute";
import { useCloudCp } from "./useCloudCp";
import { useCloudOffering } from "./useCloudOffering";
import { useCloudOrg } from "./useCloudOrg";

export const computeProvidersQueryKey = ["cloud-compute-providers"] as const;
export const computeConnectionsQueryKey = ["cloud-compute-connections"] as const;

/** How often the list is read while an account is being prepared. */
export const COMPUTE_PREPARE_POLL_MS = 3_000;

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
		refetchInterval: (query) =>
			query.state.data?.some((connection) => connection.prepare.state === "running") ? COMPUTE_PREPARE_POLL_MS : false,
		// An admin often waits on a prepare in the provider's console, with the app behind it.
		refetchIntervalInBackground: true,
		queryFn: async ({ signal }): Promise<CloudCpComputeConnection[]> =>
			(await scope.client.listComputeConnections(scope.orgId, { signal })).connections,
	});
}

/**
 * What a new session can run on: AO Cloud plus each connection that can run
 * sessions now. `offered` is false when the org has no byo_compute, or has no
 * connection ready, so a surface shows no choice at all.
 */
export function useComputeChoices(enabled = true) {
	const offering = useCloudOffering(enabled);
	const providers = useComputeProviders(enabled);
	const connections = useComputeConnections(enabled);
	// The read-only Coder entry runs Coder projects only; it is never a choice here.
	const own = (connections.data ?? []).filter((connection) => !connection.readOnly);
	const ready = own.filter((connection) => computeConnectionReady(connection, providers.data));
	return {
		offered: enabled && offering.byoCompute && ready.length > 0,
		byoCompute: enabled && offering.byoCompute,
		ready,
		connections: own,
		providers: providers.data ?? [],
		loading: connections.isLoading,
	};
}
