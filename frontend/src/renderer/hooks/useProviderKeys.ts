import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiErrorCode } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";
import type { SecretReference } from "./useSecretAccounts";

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

/** A key typed in, or where it lives in 1Password. */
export type KeyCredential = string | SecretReference;

export function credentialFields(credential: KeyCredential): { secret?: string; reference?: SecretReference } {
	if (typeof credential !== "string") return { reference: credential };
	return credential ? { secret: credential } : {};
}

/** Asks the provider whether it accepts credential, or the saved key when it is empty. */
export async function checkProviderKey(name: string, credential: KeyCredential, hostId?: string): Promise<ProviderKeyCheck> {
	const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/agents/provider-keys/{name}/check", {
		params: { path: { name } }, body: credentialFields(credential),
	});
	if (error || !data) throw apiErrorException(error, "Could not check the key.");
	return data;
}

/** Whether a login method saves its key only in Orchestrator, so the key can stay in 1Password. */
export function providerKeyLinkable(agentId: string, methodId: string): boolean {
	return methodId.startsWith("env_") && (agentId !== "continue" || methodId === "env_CONTINUE_API_KEY");
}

/** The environment variable behind an `env_<NAME>` login method. */
export function providerKeyName(methodId: string): string | undefined {
	return methodId.startsWith("env_") ? methodId.slice(4) : undefined;
}
