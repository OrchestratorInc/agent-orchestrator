import { useQuery } from "@tanstack/react-query";
import { accountHostsQuery } from "../lib/account-hosts-query";

export function useAccountHosts(baseUrl: string, accountId: string, enabled: boolean) {
	return useQuery({
		...accountHostsQuery(baseUrl, accountId),
		enabled,
		refetchInterval: (query) => (query.state.status === "error" ? 30_000 : false),
	});
}
