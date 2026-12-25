import { hashKey, type QueryClient, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { beginOrgSessionsRead, followOrgSessions } from "../lib/cloud-cp/org-sessions-hub";
import { cloudReadOnReturn, cloudReadsPaused } from "../lib/cloud-poll";
import { useCloudCp } from "./useCloudCp";

/** By query hash: the hub clock tick at which the newest read of a query that can be followed began. */
const readStarts = new Map<string, number>();
/** By query hash: how many mounted views follow it. */
const followed = new Map<string, number>();

/**
 * Call as the read of a query that can be followed begins (first thing in its
 * queryFn), so a change the stream announced before then does not read it
 * again. A view's first read begins before the view follows it.
 */
export function noteFollowedReadStart(queryKey: QueryKey): void {
	readStarts.set(hashKey(queryKey), beginOrgSessionsRead());
}

/**
 * Reads a shown query (one whose queryFn calls noteFollowedReadStart) again,
 * unless its newest read began after the change at hub clock tick `changedBy`.
 * A read from before the change is replaced. TanStack only joins the first
 * read, which has no data yet, so that one is followed by one more. While
 * nobody can see the app the change is kept for the return instead.
 */
export async function readSinceChange(queryClient: QueryClient, queryKey: QueryKey, changedBy: number): Promise<void> {
	const hash = hashKey(queryKey);
	const covered = () => (readStarts.get(hash) ?? 0) > changedBy;
	if (covered()) return;
	const shown = { queryKey, exact: true, type: "active" } as const;
	const state = queryClient.getQueryState(queryKey);
	const first = state?.fetchStatus === "fetching" && state.data === undefined;
	if (first) {
		await queryClient.refetchQueries(shown, { cancelRefetch: false });
		if (covered()) return;
	}
	if (cloudReadsPaused()) {
		const query = queryClient.getQueryCache().get(hash);
		if (query) cloudReadOnReturn(query);
		return;
	}
	// A first read that failed keeps its own retries.
	if (first && queryClient.getQueryState(queryKey)?.status === "error") return;
	// Marked before the read starts, so another view of this query keeps it.
	readStarts.set(hash, beginOrgSessionsRead());
	await queryClient.refetchQueries(shown);
}

/**
 * While `following`, reads the query under `queryKey` again after each read
 * of the organization's session list, when its stream announced a change since
 * the query's newest read began (followOrgSessions), so data those changes
 * reach is as current as the list. A read that began after the change is kept
 * and one that began before is replaced; several views following one query
 * read it once. A control plane without the stream announces nothing: there
 * the query is read with every read of the list, unless `announcedOnly` (the
 * caller has another sign of the change).
 */
export function useFollowOrgSessions(baseUrl: string, orgId: string | undefined, queryKey: QueryKey, following: boolean, { announcedOnly = false }: { announcedOnly?: boolean } = {}): void {
	const queryClient = useQueryClient();
	const { userId } = useCloudCp(following);
	const key = useRef(queryKey);
	key.current = queryKey;
	const hash = hashKey(queryKey);
	useEffect(() => {
		if (!following || orgId === undefined) return;
		followed.set(hash, (followed.get(hash) ?? 0) + 1);
		const unfollow = followOrgSessions({ baseUrl, orgId, userId }, {
			read: (changedBy, announced) => {
				if (announcedOnly && !announced) return Promise.resolve();
				return readSinceChange(queryClient, key.current, changedBy);
			},
		});
		return () => {
			unfollow();
			const count = (followed.get(hash) ?? 1) - 1;
			if (count > 0) {
				followed.set(hash, count);
			} else {
				followed.delete(hash);
				readStarts.delete(hash);
			}
		};
	}, [announcedOnly, following, baseUrl, orgId, userId, hash, queryClient]);
}
