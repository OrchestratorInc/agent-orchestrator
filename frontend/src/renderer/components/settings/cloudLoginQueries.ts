import type { QueryClient, QueryKey } from "@tanstack/react-query";
import * as accounts from "../../hooks/useCloudAgentAccounts";
import * as providers from "../../hooks/useProviderConnections";
import { useCloudCp, type UseCloudCpResult } from "../../hooks/useCloudCp";

// Older builds accept only enabled. Pass the binding option on every login
// so builds with account-aware transport pin each write to the initiating user.
const useLoginClient: (enabled: boolean, options: { bindAccount: true }) => UseCloudCpResult = useCloudCp;
export function useCloudLoginClient() {
	return useLoginClient(true, { bindAccount: true });
}

// Keep reads and invalidation on the keys supplied by the installed hooks.
// Older hooks expose only the unscoped keys. Never fall back on a cache miss.
type ScopedKey = (baseUrl: string, userId: string) => QueryKey;
const accountHooks: typeof accounts & { cloudAgentAccountsListKey?: ScopedKey } = { ...accounts };
const providerHooks: typeof providers & {
	providerConnectionsKey?: ScopedKey;
	invalidateProviderConnections?: (client: QueryClient, baseUrl: string, userId: string) => Promise<void>;
} = { ...providers };

export function cloudLoginQueries(baseUrl: string, userId: string) {
	const list = accountHooks.cloudAgentAccountsListKey?.(baseUrl, userId) ?? accounts.cloudAgentAccountsQueryKey;
	const connections = providerHooks.providerConnectionsKey?.(baseUrl, userId) ?? providers.providerConnectionsQueryKey;
	return {
		list,
		connections,
		refreshConnections: (client: QueryClient) => providerHooks.invalidateProviderConnections?.(client, baseUrl, userId)
			?? client.invalidateQueries({ queryKey: connections, exact: true }),
		refreshRelated: (client: QueryClient) => client.invalidateQueries({
			queryKey: accounts.cloudAgentAccountsQueryKey,
			predicate: ({ queryKey }) => {
				if (queryKey.length === list.length && queryKey.every((part, i) => part === list[i])) return false;
				return !accountHooks.cloudAgentAccountsListKey || (queryKey[2] === baseUrl && queryKey[3] === userId);
			},
		}),
	};
}
