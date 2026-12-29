import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { cloudMeQueryKey } from "../lib/cloud-offering";
import type { CloudCpMeResponse } from "../lib/cloud-cp/types";
import { useCloudCp } from "./useCloudCp";

function useCloudMe(enabled: boolean): CloudCpMeResponse | undefined {
	const { client, ready, baseUrl, userId } = useCloudCp(enabled);
	return useQuery<CloudCpMeResponse>({
		queryKey: [...cloudMeQueryKey, baseUrl, userId],
		enabled: enabled && ready,
		staleTime: 30_000,
		refetchOnWindowFocus: true,
		retry: 1,
		queryFn: ({ signal }) => client.me({ signal }),
	}).data;
}

/**
 * The signed-in person's control-plane user ID, as GET /me reports it (the
 * desktop's own account ID is the identity provider's, not this one). It
 * shares useCloudOffering's cached /me. Undefined until known.
 */
export function useCloudMeUserId(enabled = true): string | undefined {
	return useCloudMe(enabled)?.user.id;
}

/** The organizations the signed-in person belongs to. One that only shared a project is not among them. */
export function useCloudMemberOrgIds(enabled = true): ReadonlySet<string> {
	const organizations = useCloudMe(enabled)?.organizations;
	return useMemo(() => new Set(organizations?.map((org) => org.id)), [organizations]);
}
