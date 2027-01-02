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

import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { isCloudAgent } from "../../../../packages/shared/cloud/agents";
import type { CloudHarness } from "../components/settings/CloudHarnessLoginPanel";
import { CloudCpError, type CloudCpAgentProfileEntry } from "../lib/cloud-cp";
import { CLOUD_AGENT_PROVIDERS } from "../lib/cloud-agents";
import { useCloudCp } from "./useCloudCp";

const LIST_TIMEOUT_MS = 10_000;
const RETRY_DELAY_MS = 1_000;

export interface CloudAgentList {
	agents: readonly CloudHarness[];
	/** Listed agents Cloud reports not ready: only signed out, or unable to run. The reason is "" when Cloud gives none. */
	notReady: Readonly<Partial<Record<CloudHarness, { signedOut: boolean; reason: string }>>>;
}

const cloudAgentsQueryKey = ["cloud-agents"] as const;

const BUILT_IN_LIST: CloudAgentList = { agents: CLOUD_AGENT_PROVIDERS, notReady: {} };

function onlySignedOut({ installation, authentication }: CloudCpAgentProfileEntry["availability"]): boolean {
	return authentication === "unauthorized" && installation !== "not_installed";
}

export function offeredCloudAgents(profiles: readonly CloudCpAgentProfileEntry[]): CloudAgentList {
	const agents: CloudHarness[] = [];
	const notReady: Partial<Record<CloudHarness, { signedOut: boolean; reason: string }>> = {};
	for (const { id, availability } of profiles) {
		if (!isCloudAgent(id) || agents.includes(id)) continue;
		if (availability?.organizationPolicy === "denied") continue;
		agents.push(id);
		if (availability?.available === false) notReady[id] = { signedOut: onlySignedOut(availability), reason: availability.reason ?? "" };
	}
	return { agents, notReady };
}

function routeMissing(error: unknown): boolean {
	return error instanceof CloudCpError && (error.status === 404 || error.status === 405);
}

function refused(error: unknown): boolean {
	return error instanceof CloudCpError && error.status !== undefined && error.status >= 400 && error.status < 500;
}

/** After a login or account change: signed-out answers from before it are dropped even if the new list fails to load. */
export function refreshCloudAgents(queryClient: QueryClient, baseUrl: string, userId: string): Promise<void> {
	const lists = { queryKey: [...cloudAgentsQueryKey, baseUrl, userId] };
	queryClient.setQueriesData<CloudAgentList>(lists, (list) => list && {
		...list,
		notReady: Object.fromEntries(Object.entries(list.notReady).filter(([, state]) => !state.signedOut)),
	});
	return queryClient.invalidateQueries(lists);
}

export function useCloudAgents(orgId: string | undefined): (CloudAgentList | { agents: undefined; notReady?: undefined }) & { error: unknown } {
	const { client, ready, baseUrl, userId } = useCloudCp(true, { bindAccount: true });
	const queryClient = useQueryClient();
	const queryKey = [...cloudAgentsQueryKey, baseUrl, userId, orgId];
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
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, RETRY_DELAY_MS);
						limit.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
					});
					limit.throwIfAborted();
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
