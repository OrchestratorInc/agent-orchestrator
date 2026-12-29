import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";

const pollingScopes = new WeakMap<QueryClient, Map<string, Map<symbol, () => void>>>();

export function useSharedPollingOwner(scope: string, enabled: boolean): boolean {
	const queryClient = useQueryClient();
	const [isOwner, setIsOwner] = useState(false);

	useEffect(() => {
		if (!enabled) {
			setIsOwner(false);
			return;
		}
		let byScope = pollingScopes.get(queryClient);
		if (!byScope) {
			byScope = new Map();
			pollingScopes.set(queryClient, byScope);
		}
		let owners = byScope.get(scope);
		if (!owners) {
			owners = new Map();
			byScope.set(scope, owners);
		}
		const id = Symbol(scope);
		const sync = () => {
			setIsOwner(owners.keys().next().value === id);
		};
		owners.set(id, sync);
		sync();
		return () => {
			const wasFirst = owners.keys().next().value === id;
			owners.delete(id);
			if (owners.size === 0) {
				byScope.delete(scope);
			} else if (wasFirst) {
				owners.values().next().value?.();
			}
			setIsOwner(false);
		};
	}, [enabled, queryClient, scope]);

	return enabled && isOwner;
}
