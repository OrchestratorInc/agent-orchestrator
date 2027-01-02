import { useSyncExternalStore } from "react";
import type { QueryClient } from "@tanstack/react-query";

const trim = (baseUrl: string) => baseUrl.replace(/\/+$/, "");
/** The stream that tells each account of its tasks. */
const live = new Map<string, symbol>();
const listeners = new Set<() => void>();
const streamKey = (baseUrl: string, account: string) => `${trim(baseUrl)} ${account}`;

export const computerRequestsQueryKey = (baseUrl: string, account: string) => ["computer-requests", trim(baseUrl), account] as const;
export const computerRequestQueryKey = (baseUrl: string, account: string, id?: string) => ["computer-request", trim(baseUrl), account, ...(id ? [id] : [])] as const;

/** What a notification stream says of the account's waiting tasks: connected tells it, until ended. */
export function computerRequestsStream(queryClient: QueryClient, baseUrl: string, account: string) {
	const key = streamKey(baseUrl, account);
	const stream = Symbol(key);
	const notify = () => { for (const listener of listeners) listener(); };
	return {
		changed: () => {
			live.set(key, stream);
			notify();
			void queryClient.invalidateQueries({ queryKey: computerRequestsQueryKey(baseUrl, account) });
			void queryClient.invalidateQueries({ queryKey: computerRequestQueryKey(baseUrl, account) });
		},
		ended: () => {
			if (live.get(key) !== stream) return;
			live.delete(key);
			notify();
		},
	};
}

/** Whether a connected stream tells of the account's waiting tasks, so nothing has to ask for them. */
export function useComputerRequestsLive(baseUrl: string, account: string): boolean {
	return useSyncExternalStore((listener) => {
		listeners.add(listener);
		return () => { listeners.delete(listener); };
	}, () => live.has(streamKey(baseUrl, account)));
}
