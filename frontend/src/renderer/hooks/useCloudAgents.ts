/**
 * The coding agents Cloud offers (GET /orgs/{orgId}/agents), so a harness the
 * control plane adds shows up without a desktop release. While the answer is
 * pending, or when the control plane is older and has no such route, the
 * built-in list stands in.
 */

import { useQuery } from "@tanstack/react-query";
import { CLOUD_AGENT_PROVIDERS } from "../lib/cloud-agents";
import type { CloudHarness } from "../components/settings/CloudHarnessLoginPanel";
import { useCloudCp } from "./useCloudCp";

export function useCloudAgents(orgId: string | undefined): readonly CloudHarness[] {
	const { client, ready } = useCloudCp();
	const query = useQuery({
		queryKey: ["cloud-agents", orgId],
		enabled: ready && Boolean(orgId),
		staleTime: 5 * 60_000,
		retry: false,
		queryFn: async () => (await client.listCloudAgents(orgId ?? "")).agents.map((agent) => agent.id),
	});
	return query.data && query.data.length > 0 ? (query.data as CloudHarness[]) : CLOUD_AGENT_PROVIDERS;
}
