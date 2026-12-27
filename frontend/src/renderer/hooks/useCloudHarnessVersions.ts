/**
 * The release of each harness CLI the organization's new Cloud sessions run
 * (GET /orgs/{orgId}/harness-versions), shown read-only on the Harness page's
 * Cloud view, and whether its sessions update the CLIs themselves, which
 * organization owners and admins can change.
 */

import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import type { CloudCpClient, CloudCpHarnessVersionsResponse } from "../lib/cloud-cp";
import { CloudCpError } from "../lib/cloud-cp";
import type { AgentId } from "../lib/agent-options";
import { useCloudCp } from "./useCloudCp";
import { useCloudGate } from "./useCloudGate";
import { useCloudOrg } from "./useCloudOrg";
import { updateAdvisoryRefreshInterval } from "./useHarnessUpdates";

/** The harnesses whose release AO Cloud manages. */
export const CLOUD_VERSIONED_HARNESSES: ReadonlySet<AgentId> = new Set<AgentId>(["claude-code", "codex", "cursor"]);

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
		refetchOnMount: "always",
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
	/** Turns a harness's auto-update on or off for the organization's sessions (org admins). */
	setAutoUpdate: (agentId: AgentId, enabled: boolean) => Promise<{ error?: string }>;
}

export function useCloudHarnessVersions(): CloudHarnessVersions {
	const { t } = useTranslation();
	const queryClient = useQueryClient();
	const { cloudEnabled } = useCloudGate();
	const { client, ready, baseUrl, userId } = useCloudCp(cloudEnabled);
	const { org } = useCloudOrg(cloudEnabled);
	const orgId = org?.id ?? "";
	const enabled = cloudEnabled && ready && orgId !== "";
	const query = useQuery(cloudHarnessVersionsQueryOptions({ client, baseUrl, userId, orgId, enabled }));
	const setAutoUpdate = useCallback(async (agentId: AgentId, autoUpdate: boolean): Promise<{ error?: string }> => {
		const queryKey = cloudHarnessVersionsQueryKey(baseUrl, userId, orgId);
		try {
			await queryClient.cancelQueries({ queryKey });
			const updated = await client.setOrgHarnessAutoUpdate(orgId, agentId, autoUpdate);
			queryClient.setQueryData<CloudCpHarnessVersionsResponse | null>(queryKey, (current) => current && {
				...current,
				agents: current.agents.map((entry) => entry.agentId === agentId ? updated : entry),
			});
			return {};
		} catch (error) {
			return { error: error instanceof CloudCpError ? error.message : t("settings.harness.cloud.autoUpdateFailed") };
		}
	}, [baseUrl, client, orgId, queryClient, t, userId]);
	return { data: query.data, isPending: enabled && query.isPending, setAutoUpdate };
}

/** The release new Cloud sessions run of one harness. */
export function cloudHarnessVersion(data: CloudCpHarnessVersionsResponse | null | undefined, agentId: AgentId): string | undefined {
	const entry = data?.agents.find((candidate) => candidate.agentId === agentId);
	return entry && (entry.advisory.currentVersion?.trim() || entry.selectedVersion || entry.defaultVersion);
}
