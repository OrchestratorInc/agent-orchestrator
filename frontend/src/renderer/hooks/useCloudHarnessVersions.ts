/**
 * The release of each harness CLI the organization's new Cloud sessions run
 * (GET /orgs/{orgId}/harness-versions), shown read-only on the Harness page's
 * Cloud view, and whether its sessions update the CLIs themselves, which
 * organization owners and admins can change.
 */

import { queryOptions, useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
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

export type CloudAutoUpdateChange = { agentIds: AgentId[]; enabled: boolean };

export interface CloudAutoUpdate {
	/** The change being saved, also when it started before this page opened. */
	pending?: CloudAutoUpdateChange;
	/** The agents the last change did not reach or that were changed back meanwhile, and the control plane's reason, also when it started before this page opened. */
	failure?: CloudAutoUpdateChange & { reason?: string };
	change: (change: CloudAutoUpdateChange) => void;
}

/** Turns auto-update on or off for the organization's sessions (org admins), then reads what the control plane kept. */
export function useCloudAutoUpdate(): CloudAutoUpdate {
	const queryClient = useQueryClient();
	const { cloudEnabled } = useCloudGate();
	const { client, baseUrl, userId } = useCloudCp(cloudEnabled, { bindAccount: true });
	const { org } = useCloudOrg(cloudEnabled);
	const orgId = org?.id ?? "";
	const mutationKey = ["cloud-harness-auto-update", baseUrl, userId, orgId];
	const save = useMutation({
		mutationKey,
		scope: { id: mutationKey.join(" ") },
		mutationFn: async ({ agentIds, enabled }: CloudAutoUpdateChange): Promise<CloudAutoUpdate["failure"] | null> => {
			const results = await Promise.all(agentIds.map((agentId) => client.setOrgHarnessAutoUpdate(orgId, agentId, enabled).then(
				(entry) => ({ agentId, entry, error: undefined }),
				(error: unknown) => ({ agentId, entry: undefined, error }),
			)));
			const { queryKey, queryFn } = cloudHarnessVersionsQueryOptions({ client, baseUrl, userId, orgId, enabled: true });
			await queryClient.cancelQueries({ queryKey });
			queryClient.setQueryData(queryKey, (current) => current && {
				...current,
				agents: current.agents.map((entry) => {
					const result = results.find(({ agentId }) => agentId === entry.agentId);
					// Until a read says otherwise, an agent that could not be turned off counts as on, so the switch offers it again.
					return result ? result.entry ?? { ...entry, autoUpdate: entry.autoUpdate || !enabled } : entry;
				}),
			});
			const fresh = await queryClient.fetchQuery({ queryKey, queryFn, staleTime: 0 }).catch(() => undefined);
			const failed = results.filter(({ agentId, entry }) => {
				const kept = fresh?.agents.find((candidate) => candidate.agentId === agentId)?.autoUpdate;
				return kept === undefined ? !entry : kept !== enabled;
			});
			if (failed.length === 0) return null;
			const error = failed.find((result) => result.error !== undefined)?.error;
			return { agentIds: failed.map(({ agentId }) => agentId), enabled, reason: error instanceof CloudCpError ? error.message : undefined };
		},
	});
	const latest = useMutationState({
		filters: { mutationKey, exact: true },
		select: ({ state }) => ({
			pending: state.status === "pending" ? state.variables as CloudAutoUpdateChange : undefined,
			failure: state.status === "success" ? (state.data as CloudAutoUpdate["failure"] | null) ?? undefined : undefined,
		}),
	}).at(-1);
	return { pending: latest?.pending, failure: latest?.failure, change: save.mutate };
}

/** The release new Cloud sessions run of one harness. */
export function cloudHarnessVersion(data: CloudCpHarnessVersionsResponse | null | undefined, agentId: AgentId): string | undefined {
	const entry = data?.agents.find((candidate) => candidate.agentId === agentId);
	return entry && (entry.advisory.currentVersion?.trim() || entry.selectedVersion || entry.defaultVersion);
}
