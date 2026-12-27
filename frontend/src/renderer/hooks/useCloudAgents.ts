/**
 * The coding agents Cloud offers (GET /orgs/{orgId}/agents), so the control
 * plane decides which harnesses the Cloud harness page lists and in what order,
 * and can hold one back for an organization there.
 *
 * Only ids this app can render are kept: a harness it has no label, avatar or
 * login for stays out until a desktop release adds it. The built-in list stands
 * in when the list cannot be loaded: silently for a control plane that predates
 * the route (404/405), and with the error for any other failure. While the
 * answer is pending the list is undefined, so rows never reorder after first
 * paint.
 */

import { useQuery } from "@tanstack/react-query";
import { isCloudAgent } from "../../../../packages/shared/cloud/agents";
import type { CloudHarness } from "../components/settings/CloudHarnessLoginPanel";
import { CloudCpError, type CloudCpAgentProfileEntry } from "../lib/cloud-cp";
import { CLOUD_AGENT_PROVIDERS } from "../lib/cloud-agents";
import { useCloudCp } from "./useCloudCp";

const LIST_TIMEOUT_MS = 10_000;

export function offeredCloudAgents(agents: readonly CloudCpAgentProfileEntry[]): CloudHarness[] {
	const ids: CloudHarness[] = [];
	for (const agent of agents) {
		if (!isCloudAgent(agent.id) || ids.includes(agent.id)) continue;
		if (agent.availability?.organizationPolicy === "denied") continue;
		ids.push(agent.id);
	}
	return ids;
}

function routeMissing(error: unknown): boolean {
	return error instanceof CloudCpError && (error.status === 404 || error.status === 405);
}

function refused(error: unknown): boolean {
	return error instanceof CloudCpError && error.status !== undefined && error.status >= 400 && error.status < 500;
}

export function useCloudAgents(orgId: string | undefined): { agents: readonly CloudHarness[] | undefined; error: unknown } {
	const { client, ready } = useCloudCp();
	const query = useQuery({
		queryKey: ["cloud-agents", orgId],
		enabled: ready && Boolean(orgId),
		staleTime: 5 * 60_000,
		retry: (failures, error) => failures < 1 && !refused(error),
		queryFn: async ({ signal }): Promise<readonly CloudHarness[]> => {
			try {
				return offeredCloudAgents((await client.listCloudAgents(orgId ?? "", { signal: AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]) })).agents);
			} catch (error) {
				if (routeMissing(error)) return CLOUD_AGENT_PROVIDERS;
				throw error;
			}
		},
	});
	if (query.data) return { agents: query.data, error: null };
	return { agents: query.error ? CLOUD_AGENT_PROVIDERS : undefined, error: query.error };
}
