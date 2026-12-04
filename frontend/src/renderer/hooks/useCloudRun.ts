/**
 * One AO Cloud run (an orchestrator file's recipe, started with `ao run`) as a
 * sidebar run group reads it: polled while it goes, with its Retry failed and
 * Cancel actions. The group only mounts while the organization's offering
 * lists runs.
 */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { CloudCpRun } from "../lib/cloud-cp";
import { cloudRunPollInterval } from "../lib/cloud-runs";
import { useCloudCp } from "./useCloudCp";
import { cloudSessionsQueryKey } from "./useWorkspaceQuery";

export const cloudRunQueryKey = ["cloud-run"] as const;

export function useCloudRunScope(orgId: string, runId: string) {
	const { client, baseUrl, ready } = useCloudCp();
	return {
		client,
		ready: ready && orgId !== "" && runId !== "",
		queryKey: [...cloudRunQueryKey, baseUrl, orgId, runId] as const,
	};
}

export function useCloudRun(orgId: string, runId: string) {
	const { client, ready, queryKey } = useCloudRunScope(orgId, runId);
	return useQuery<CloudCpRun>({
		queryKey,
		enabled: ready,
		queryFn: async ({ signal }) => (await client.getRun(orgId, runId, { signal })).run,
		refetchInterval: (query) => cloudRunPollInterval(query.state.data),
	});
}

/**
 * Retry failed (resumeRun: failed and not-started items queue again) and
 * Cancel (cancelRun: running sessions end, pending items are canceled). The
 * answer is the run as it now is; the session list refreshes for the sessions
 * a retry starts or a cancel ends.
 */
export function useCloudRunActions(orgId: string, runId: string) {
	const queryClient = useQueryClient();
	const { client, queryKey } = useCloudRunScope(orgId, runId);
	const settle = (run: CloudCpRun) => {
		queryClient.setQueryData(queryKey, run);
		void queryClient.invalidateQueries({ queryKey: cloudSessionsQueryKey });
	};
	const retry = useMutation({
		mutationFn: async () => (await client.resumeRun(orgId, runId)).run,
		onSuccess: settle,
	});
	const cancel = useMutation({
		mutationFn: async () => (await client.cancelRun(orgId, runId)).run,
		onSuccess: settle,
	});
	return { retry, cancel };
}
