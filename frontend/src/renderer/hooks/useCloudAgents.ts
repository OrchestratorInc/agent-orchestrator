/**
 * The coding agents Cloud offers (GET /orgs/{orgId}/agents), so the control
 * plane decides which harnesses the page lists and in what order, and can hold
 * one back for an organization.
 *
 * Only ids this app can render are kept: a harness it has no label, avatar or
 * login for stays out until a desktop release adds it. The built-in list stands
 * in only for a control plane that predates the route (404/405); any other
 * failure is returned, not hidden. While the answer is pending the list is
 * undefined, so rows never reorder after first paint.
 */

import { useQuery } from "@tanstack/react-query";
import { isCloudAgent } from "../../../../packages/shared/cloud/agents";
import type { CloudHarness } from "../components/settings/CloudHarnessLoginPanel";
import { CloudCpError, type CloudCpAgentProfileEntry } from "../lib/cloud-cp";
import { CLOUD_AGENT_PROVIDERS } from "../lib/cloud-agents";
import { useCloudCp } from "./useCloudCp";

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

export function useCloudAgents(orgId: string | undefined): { agents: readonly CloudHarness[] | undefined; error: unknown } {
	const { client, ready } = useCloudCp();
	const query = useQuery({
		queryKey: ["cloud-agents", orgId],
		enabled: ready && Boolean(orgId),
		staleTime: 5 * 60_000,
		retry: false,
		queryFn: async (): Promise<readonly CloudHarness[]> => {
			try {
				return offeredCloudAgents((await client.listCloudAgents(orgId ?? "")).agents);
			} catch (error) {
				if (routeMissing(error)) return CLOUD_AGENT_PROVIDERS;
				throw error;
			}
		},
	});
	return { agents: query.data, error: query.error };
}
