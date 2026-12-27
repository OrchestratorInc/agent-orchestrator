import { useQuery, useQueryClient, type UseQueryOptions } from "@tanstack/react-query";
import { useEffect } from "react";

export type SessionModelBinding = { accountId?: string; pending: boolean };

// A move can advertise its target before the controller changes. Observe an
// empty key meanwhile, so leaving the old query cancels its pending request.
// Only discard previous answers once the move commits. A failed move can
// reuse the original list, but A after A-B-A must ask the new controller.
export function useSessionModelsQuery<T>(
	{ queryKey, enabled, ...options }: Omit<UseQueryOptions<T>, "enabled"> & { enabled: boolean },
	binding?: SessionModelBinding,
) {
	const client = useQueryClient();
	const account = binding?.pending ? null : binding?.accountId ?? "";
	const result = useQuery({
		...options,
		queryKey: [...queryKey, account],
		enabled: enabled && account !== null,
	});
	// Run after useQuery moves its observer. Leave other mounted surfaces alone.
	useEffect(() => {
		if (account === null) return;
		client.removeQueries({
			queryKey,
			predicate: (query) => query.getObserversCount() === 0 && query.queryKey.at(-1) !== account,
		});
	}, [account, client, queryKey]);
	return result;
}
