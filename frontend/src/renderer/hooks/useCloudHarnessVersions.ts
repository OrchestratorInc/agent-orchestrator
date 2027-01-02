/**
 * The release of each harness CLI the organization's new Cloud sessions run
 * (GET /orgs/{orgId}/harness-versions), shown read-only on the Harness page's
 * Cloud view.
 */

import { queryOptions, useQuery } from "@tanstack/react-query";
import type { CloudCpClient, CloudCpHarnessVersionsResponse } from "../lib/cloud-cp";
import { CloudCpError } from "../lib/cloud-cp";
import type { AgentId } from "../lib/agent-options";
import { useCloudCp } from "./useCloudCp";
import { useCloudGate } from "./useCloudGate";
import { useCloudOrg } from "./useCloudOrg";
import { updateAdvisoryRefreshInterval } from "./useHarnessUpdates";

/** Stands in for the harness-versions answer until one is loaded. */
const CLOUD_VERSIONED_HARNESSES: ReadonlySet<AgentId> = new Set<AgentId>(["claude-code", "codex", "cursor"]);

function cloudHarnessVersionsQueryKey(baseUrl: string, userId: string, orgId: string) {
	return ["cloud-harness-versions", baseUrl, userId, orgId] as const;
}

function cloudHarnessVersionsQueryOptions(scope: { client: CloudCpClient; baseUrl: string; userId: string; orgId: string; enabled: boolean }) {
	return queryOptions<CloudCpHarnessVersionsResponse | null>({
		queryKey: cloudHarnessVersionsQueryKey(scope.baseUrl, scope.userId, scope.orgId),
		enabled: scope.enabled,
		// The control plane caches the publishers' answers; this only reads them,
		// on the schedule the local advisories refresh on.
		staleTime: (query) => updateAdvisoryRefreshInterval(query.state.status === "error"),
		refetchInterval: (query) => updateAdvisoryRefreshInterval(query.state.status === "error"),
		refetchIntervalInBackground: true,
		retry: false,
		queryFn: async ({ signal }): Promise<CloudCpHarnessVersionsResponse | null> => {
			try {
				return await scope.client.listOrgHarnessVersions(scope.orgId, undefined, { signal });
			} catch (error) {
				// A control plane that predates harness versions has nothing to show.
				if (error instanceof CloudCpError && (error.status === 404 || error.status === 405)) return null;
				throw error;
			}
		},
	});
}

export interface CloudHarnessVersions {
	/** The versions; null from a control plane without them, undefined while loading or failed. */
	data: CloudCpHarnessVersionsResponse | null | undefined;
	isPending: boolean;
}

export function useCloudHarnessVersions(): CloudHarnessVersions {
	const { cloudEnabled } = useCloudGate();
	const { client, ready, baseUrl, userId } = useCloudCp(cloudEnabled);
	const { org } = useCloudOrg(cloudEnabled);
	const orgId = org?.id ?? "";
	const enabled = cloudEnabled && ready && orgId !== "";
	const query = useQuery(cloudHarnessVersionsQueryOptions({ client, baseUrl, userId, orgId, enabled }));
	return { data: query.data, isPending: enabled && query.isPending };
}

/** AO Cloud manages this harness's release, so it has a version to show: a loaded answer decides by listing it. */
export function isCloudVersionedHarness(data: CloudCpHarnessVersionsResponse | null | undefined, agentId: AgentId): boolean {
	return data ? data.agents.some((candidate) => candidate.agentId === agentId) : CLOUD_VERSIONED_HARNESSES.has(agentId);
}

/** The release new Cloud sessions run of one harness. */
export function cloudHarnessVersion(data: CloudCpHarnessVersionsResponse | null | undefined, agentId: AgentId): string | undefined {
	const entry = data?.agents.find((candidate) => candidate.agentId === agentId);
	return entry && (entry.advisory.currentVersion?.trim() || entry.selectedVersion || entry.defaultVersion);
}
