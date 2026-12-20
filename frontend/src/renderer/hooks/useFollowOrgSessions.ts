import { type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { followOrgSessions } from "../lib/cloud-cp/org-sessions-hub";

/**
 * While `following`, reads the query under `queryKey` again after each read
 * of the organization's session list, when its stream announced a change since
 * the query's newest read began (followOrgSessions), so data those changes
 * reach is as current as the list. `readStartedAt` holds when that read
 * began, as a hub clock tick (set it to beginOrgSessionsRead() as the read
 * begins): it is kept when it began after the change, and replaced when it
 * began before.
 */
export function useFollowOrgSessions(
	baseUrl: string,
	orgId: string | undefined,
	queryKey: QueryKey,
	following: boolean,
	readStartedAt: { readonly current: number },
): void {
	const queryClient = useQueryClient();
	const key = useRef(queryKey);
	key.current = queryKey;
	useEffect(() => {
		if (!following || orgId === undefined) return;
		return followOrgSessions({ baseUrl, orgId }, {
			read: (changedBy) => readStartedAt.current > changedBy
				? Promise.resolve()
				: queryClient.refetchQueries({ queryKey: key.current, exact: true }),
		});
	}, [following, baseUrl, orgId, queryClient, readStartedAt]);
}
