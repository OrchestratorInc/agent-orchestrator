import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { components } from "../../api/schema";
import { apiErrorException } from "../lib/api-error-exception";
import { clientForSessionHost } from "../lib/host-clients";
import { LOCAL_HOST } from "../lib/hosts";
import { useUiStore } from "../stores/ui-store";

export type SecretAccount = components["schemas"]["SecretAccount"];
export type SecretReference = components["schemas"]["SecretReference"];

const secretAccountsQueryKey = (hostId?: string) => ["secret-accounts", hostId ?? LOCAL_HOST] as const;
const NO_ACCOUNTS: SecretAccount[] = [];

export function useSecretAccounts(hostId?: string, enabled = true) {
	return useQuery({
		queryKey: secretAccountsQueryKey(hostId),
		enabled,
		retry: false,
		staleTime: 30_000,
		queryFn: async (): Promise<SecretAccount[]> => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/secrets/accounts");
			if (error || !data) throw apiErrorException(error);
			return data.accounts;
		},
	});
}

/** The 1Password accounts a value on this host can be read from: none until one is added in Settings. */
export function useSecretSources(hostId?: string, enabled = true): SecretAccount[] {
	const shown = useUiStore((state) => state.developerMode) && enabled;
	const { data } = useSecretAccounts(hostId, shown);
	return shown && data ? data : NO_ACCOUNTS;
}

export function useInvalidateSecretAccounts(hostId?: string) {
	const queryClient = useQueryClient();
	return () => queryClient.invalidateQueries({ queryKey: secretAccountsQueryKey(hostId) });
}

export async function saveSecretAccount(input: { id?: string; name: string; account: string }, hostId?: string): Promise<void> {
	const client = clientForSessionHost(hostId);
	const body = { name: input.name, account: input.account };
	const { error } = input.id
		? await client.PUT("/api/v1/secrets/accounts/{accountId}", { params: { path: { accountId: input.id } }, body })
		: await client.POST("/api/v1/secrets/accounts", { body });
	if (error) throw apiErrorException(error);
}

export async function removeSecretAccount(accountId: string, hostId?: string): Promise<void> {
	const { error } = await clientForSessionHost(hostId).DELETE("/api/v1/secrets/accounts/{accountId}", { params: { path: { accountId } } });
	if (error) throw apiErrorException(error);
}

/** Reads a value from 1Password on this computer, for a Cloud session. */
export async function readSecret(reference: SecretReference): Promise<string> {
	const { data, error } = await clientForSessionHost(LOCAL_HOST).POST("/api/v1/secrets/read", { body: reference });
	if (error || !data) throw apiErrorException(error);
	return data.value;
}

/** Saves a secret in a private file on the host and returns the file's path. */
export async function saveSecretFile(secret: { value: string } | { reference: SecretReference }, hostId?: string): Promise<string> {
	const { data, error } = await clientForSessionHost(hostId).POST("/api/v1/secrets/files", { body: secret });
	if (error || !data) throw apiErrorException(error);
	return data.path;
}
