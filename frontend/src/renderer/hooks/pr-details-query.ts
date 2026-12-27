import { queryOptions, useQuery, useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import type { SessionPRSummary } from "./useSessionScmSummary";

class PRRateLimit extends Error {
	constructor(readonly retryAt: number, cause: unknown) {
		super("PR details rate limited", { cause });
	}
}

const limits = new WeakMap<QueryClient, Map<string, PRRateLimit>>();

export async function readPRDetails<T>(client: QueryClient, scope: string, read: () => Promise<T>): Promise<T> {
	const active = limits.get(client)?.get(scope);
	if (active && active.retryAt > Date.now()) throw active;
	limits.get(client)?.delete(scope);
	try {
		return await read();
	} catch (error) {
		const failure = (error instanceof Error && error.cause ? error.cause : error) as {
			status?: number; code?: string; retryAfterMs?: number; details?: { retryAfterSeconds?: number };
		};
		if (failure?.status !== 429 && !["SCM_RATE_LIMITED", "github_rate_limited", "rate_limited"].includes(failure?.code ?? "")) throw error;
		const hint = failure.retryAfterMs ?? (failure.details?.retryAfterSeconds ?? 0) * 1000;
		const delay = Number.isFinite(hint) && hint > 0 && hint <= 86_400_000 ? Math.max(1000, hint) : 60_000;
		const paused = limits.get(client) ?? new Map<string, PRRateLimit>();
		const limited = new PRRateLimit(Math.max(paused.get(scope)?.retryAt ?? 0, Date.now() + delay), error);
		paused.set(scope, limited);
		limits.set(client, paused);
		throw limited;
	}
}

export function retryAtReset(error: unknown) {
	return error instanceof PRRateLimit ? Math.max(1, error.retryAt - Date.now()) : false;
}

export function prDetailsOptions<T>(key: QueryKey, scope: string, pr: SessionPRSummary | undefined, enabled: boolean, read: () => Promise<T>) {
	return queryOptions<T>({
		queryKey: [...key, pr?.headSha, pr?.updatedAt, pr?.state, pr?.mergeability?.state, pr?.ci.state, pr?.review?.decision],
		enabled,
		staleTime: 30_000,
		retry: false,
		refetchInterval: (query) => query.state.fetchStatus === "idle" && retryAtReset(query.state.error),
		queryFn: ({ client }) => readPRDetails(client, scope, read),
	});
}

export function useLivePRDetails<T>(key: QueryKey, scope: string, pr: SessionPRSummary | undefined, enabled: boolean, read: () => Promise<T>) {
	const client = useQueryClient();
	const query = useQuery(prDetailsOptions(key, scope, pr, enabled, read));
	const previous = enabled && !query.data && query.isError
		? client.getQueryCache().findAll({ queryKey: key }).sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)[0]?.state.data as T | undefined
		: undefined;
	const retryAt = query.error instanceof PRRateLimit ? query.error.retryAt : undefined;
	return {
		data: enabled ? query.data ?? previous : undefined,
		failed: enabled && query.isError,
		fetching: enabled && query.isFetching,
		retryAt: enabled ? retryAt : undefined,
		retry: () => { if (enabled && (!retryAt || Date.now() >= retryAt)) void query.refetch({ cancelRefetch: false }); },
	};
}
