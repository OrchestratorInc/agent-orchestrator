import { hashKey, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { beginOrgSessionsRead, followOrgSessions } from "../lib/cloud-cp/org-sessions-hub";
import { useCloudCp } from "./useCloudCp";

/** By query hash: the hub clock tick at which a followed query's newest read began. */
const readStarts = new Map<string, number>();
/** By query hash: how many mounted views follow it. */
const followed = new Map<string, number>();

/**
 * Call as a followed query's read begins (first thing in its queryFn), so a
 * change the stream announced before then does not read it again.
 */
export function noteFollowedReadStart(queryKey: QueryKey): void {
	const hash = hashKey(queryKey);
	if (followed.has(hash)) readStarts.set(hash, beginOrgSessionsRead());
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
				if ((readStarts.get(hash) ?? 0) > changedBy) return Promise.resolve();
				// Marked before the read starts, so another view following this query keeps it.
				readStarts.set(hash, beginOrgSessionsRead());
				return queryClient.refetchQueries({ queryKey: key.current, exact: true });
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
