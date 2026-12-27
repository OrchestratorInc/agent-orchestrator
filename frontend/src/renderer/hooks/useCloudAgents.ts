/**
 * The coding agents Cloud offers (GET /orgs/{orgId}/agents), so the control
 * plane decides which harnesses the Cloud harness page lists and in what order,
 * and can hold one back for an organization there.
 *
 * Only ids this app can render are kept: a harness it has no label, avatar or
 * login for stays out until a desktop release adds it. The built-in list stands
 * in until a first list has loaded: silently for a control plane that predates
 * the route (404/405), and with the error for any other failure. Before the
 * first answer the list is undefined, so rows never reorder after first paint.
 */

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCloudAgent } from "../../../../packages/shared/cloud/agents";
import type { CloudHarness } from "../components/settings/CloudHarnessLoginPanel";
import { CloudCpError, type CloudCpAgentProfileEntry } from "../lib/cloud-cp";
import { CLOUD_AGENT_PROVIDERS } from "../lib/cloud-agents";
import { useCloudCp } from "./useCloudCp";

const LIST_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 1_000;

export interface CloudAgentList {
	agents: readonly CloudHarness[];
	/** Listed agents Cloud cannot run now, with its reason ("" when it gives none). Being signed out is not one. */
	unavailable: Readonly<Partial<Record<CloudHarness, string>>>;
}

const BUILT_IN_LIST: CloudAgentList = { agents: CLOUD_AGENT_PROVIDERS, unavailable: {} };

function onlySignedOut({ installation, authentication }: CloudCpAgentProfileEntry["availability"]): boolean {
	return authentication === "unauthorized" && installation !== "not_installed";
}

export function offeredCloudAgents(profiles: readonly CloudCpAgentProfileEntry[]): CloudAgentList {
	const agents: CloudHarness[] = [];
	const unavailable: Partial<Record<CloudHarness, string>> = {};
	for (const { id, availability } of profiles) {
		if (!isCloudAgent(id) || agents.includes(id)) continue;
		if (availability?.organizationPolicy === "denied") continue;
		agents.push(id);
		if (availability?.available === false && !onlySignedOut(availability)) unavailable[id] = availability.reason ?? "";
	}
	return { agents, unavailable };
}

function routeMissing(error: unknown): boolean {
	return error instanceof CloudCpError && (error.status === 404 || error.status === 405);
}

function refused(error: unknown): boolean {
	return error instanceof CloudCpError && error.status !== undefined && error.status >= 400 && error.status < 500;
}

export function useCloudAgents(orgId: string | undefined): (CloudAgentList | { agents: undefined; unavailable?: undefined }) & { error: unknown } {
	const { client, ready, baseUrl, userId } = useCloudCp();
	const queryClient = useQueryClient();
	const queryKey = ["cloud-agents", baseUrl, userId, orgId];
	const query = useQuery({
		queryKey,
		enabled: ready && Boolean(orgId),
		staleTime: 5 * 60_000,
		// Retried below instead, so both attempts share one time limit.
		retry: false,
		queryFn: async ({ signal }): Promise<CloudAgentList> => {
			const limit = AbortSignal.any([signal, AbortSignal.timeout(LIST_TIMEOUT_MS)]);
			const list = () => client.listCloudAgents(orgId ?? "", { signal: limit });
			try {
				const { agents } = await list().catch(async (error: unknown) => {
					if (limit.aborted || refused(error)) throw error;
					await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
					return list();
				});
				return offeredCloudAgents(agents);
			} catch (error) {
				if (routeMissing(error)) return queryClient.getQueryData<CloudAgentList>(queryKey) ?? BUILT_IN_LIST;
				throw error;
			}
		},
	});
	if (query.data) return { ...query.data, error: null };
	// isFetched outlasts a refetch after a failure, which would otherwise read as pending and unmount an open login.
	return query.isFetched ? { ...BUILT_IN_LIST, error: query.error } : { agents: undefined, error: null };
}
