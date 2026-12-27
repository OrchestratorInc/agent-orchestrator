import { hashKey, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { useEffect, useRef } from "react";

type Caller = { scope: string };
type PendingRefresh = { controller: AbortController; callers: Set<Caller>; promise: Promise<void> };
const refreshes = new WeakMap<QueryClient, Map<string, PendingRefresh>>();

export function cancelAccountLimitsRefresh(client: QueryClient, key: QueryKey) {
	refreshes.get(client)?.get(hashKey(key))?.controller.abort();
}

function startRefresh<T>(
	client: QueryClient,
	key: QueryKey,
	scope: string,
	read: (signal: AbortSignal) => Promise<T>,
	reload?: () => Promise<unknown>,
): PendingRefresh {
	const controller = new AbortController();
	const { signal } = controller;
	const target = { queryKey: key, exact: true };
	const query = client.getQueryCache().find(target);
	const staleVersion = query?.state.isInvalidated ? query.state.dataUpdateCount : undefined;
	const unsubscribe = client.getQueryCache().subscribe((event) => {
		if (event.query.queryHash !== scope) return;
		const action = event.type === "updated" ? event.action : undefined;
		if (event.type === "removed" || action?.type === "invalidate" || (action?.type === "success" && action.manual)) {
			controller.abort();
		}
	});
	const clear = () => {
		unsubscribe();
		const pending = refreshes.get(client);
		if (pending?.get(scope)?.controller !== controller) return;
		pending.delete(scope);
		if (staleVersion !== undefined && query?.state.dataUpdateCount === staleVersion) query.invalidate();
	};
	signal.addEventListener("abort", clear, { once: true });
	const run = async () => {
		if (query?.state.data !== undefined && query.state.fetchStatus !== "idle") void client.cancelQueries(target);
		// TanStack emits a new invalidation only when the previous one has been cleared.
		if (staleVersion !== undefined) query?.setState({ isInvalidated: false });
		let data: T;
		try {
			data = await read(signal);
			if (signal.aborted) return;
			await client.cancelQueries(target);
		} catch (error) {
			if (signal.aborted) return;
			void reload?.().catch(() => {});
			throw error;
		}
		if (signal.aborted) return;
		unsubscribe();
		client.setQueryData<T>(key, data);
		await reload?.();
	};
	return { controller, callers: new Set(), promise: run().finally(clear) };
}

export function useAccountLimitsRefresh<T>(
	key: QueryKey | null,
	read: (signal: AbortSignal) => Promise<T>,
	reload?: () => Promise<unknown>,
) {
	const client = useQueryClient();
	const scope = key && hashKey(key);
	const active = useRef<Caller | null>(null);
	useEffect(() => {
		if (!scope) return;
		const caller = { scope };
		active.current = caller;
		return () => {
			active.current = null;
			const pending = refreshes.get(client)?.get(scope);
			if (pending?.callers.delete(caller) && pending.callers.size === 0) pending.controller.abort();
		};
	}, [scope, client]);

	return async () => {
		const caller = active.current;
		if (!caller || !key || caller.scope !== scope) return;
		let pending = refreshes.get(client);
		if (!pending) {
			pending = new Map();
			refreshes.set(client, pending);
		}
		let refresh = pending.get(scope);
		if (!refresh) {
			refresh = startRefresh(client, key, scope, read, reload);
			pending.set(scope, refresh);
		}
		refresh.callers.add(caller);
		try {
			await refresh.promise;
		} catch (error) {
			if (active.current === caller) throw error;
			return;
		}
		if (active.current !== caller || refresh.controller.signal.aborted) return;
		return client.getQueryData<T>(key);
	};
}
