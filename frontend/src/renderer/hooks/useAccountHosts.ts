import { useQuery } from "@tanstack/react-query";
import { listAccountRemoteHosts } from "../lib/account-remote-hosts";

export const accountHostsKey = (baseUrl: string) => ["account-remote-hosts", baseUrl] as const;

/** Only what a view shows: the cache never holds other hosts' tokens. */
export function useAccountHosts(baseUrl: string, enabled: boolean) {
	return useQuery({
		queryKey: accountHostsKey(baseUrl),
		queryFn: async () => (await listAccountRemoteHosts(baseUrl)).map(({ hostId, label, cloudAccess }) => ({ hostId, label, cloudAccess })),
		enabled,
		refetchInterval: (query) => (query.state.status === "error" ? 30_000 : false),
	});
}
