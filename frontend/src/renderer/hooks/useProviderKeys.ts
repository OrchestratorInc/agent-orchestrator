import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiErrorCode } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";

export type ProviderKey = components["schemas"]["ProviderKey"];
export type ProviderKeyCheck = components["schemas"]["ProviderKeyCheck"];

export const providerKeysQueryKey = (hostId?: string) => hostId ? ["provider-keys", hostId] as const : ["provider-keys"] as const;

export async function fetchProviderKeys(hostId?: string): Promise<ProviderKey[]> {
	const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/agents/provider-keys");
	if (error || !data) throw apiErrorException(error, "Could not load API keys.");
	return data.keys;
}

/** Saved provider keys, without their values. */
export function useProviderKeys(hostId?: string, enabled = true) {
	return useQuery({ queryKey: providerKeysQueryKey(hostId), queryFn: () => fetchProviderKeys(hostId), staleTime: 30_000, enabled });
}

export function useInvalidateProviderKeys(hostId?: string) {
	const queryClient = useQueryClient();
	return () => queryClient.invalidateQueries({ queryKey: providerKeysQueryKey(hostId) });
}

// Credentials go straight to the daemon and stay out of React Query's cache.

/** Removes a key AO saved, and AO's copy of it in the OS user environment. */
export async function removeProviderKey(name: string, hostId?: string, revision?: string): Promise<ProviderKey> {
	const { data, error } = await clientForSessionHost(hostId).DELETE("/api/v1/agents/provider-keys/{name}", {
		params: { path: { name }, ...(revision ? { query: { revision } } : {}) },
	});
	if (error || !data) throw Object.assign(apiErrorException(error, "Could not remove the key."), { code: apiErrorCode(error) });
	return data;
}

/** Asks the provider whether it accepts secret, or the saved key when secret is empty. */
export async function checkProviderKey(name: string, secret: string, hostId?: string): Promise<ProviderKeyCheck> {
	const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/agents/provider-keys/{name}/check", {
		params: { path: { name } }, body: secret ? { secret } : {},
	});
	if (error || !data) throw apiErrorException(error, "Could not check the key.");
	return data;
}

/** The environment variable behind an `env_<NAME>` login method. */
export function providerKeyName(methodId: string): string | undefined {
	return methodId.startsWith("env_") ? methodId.slice(4) : undefined;
}
