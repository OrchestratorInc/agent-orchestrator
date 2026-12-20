import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";
import { aoBridge } from "../lib/bridge";
import { useSharedPollingOwner } from "./useSharedPollingOwner";

const RUNS_ELSEWHERE_POLL_MS = 30_000;
export const computerUseRunsElsewhereQueryKey = ["computer-use", "runs-elsewhere"] as const;

/**
 * Whether another computer serves this computer's computer-use steps. While
 * one does, this computer's chats make computer-use calls even with "Let
 * agents use this computer" off or no Cua Driver here, so their timelines are
 * live too.
 */
export function useComputerUseRunsElsewhere(enabled: boolean): boolean {
	const queryClient = useQueryClient();
	const ownsPoll = useSharedPollingOwner("computer-use:runs-elsewhere", enabled);
	useEffect(
		() => (ownsPoll ? aoBridge.remotes.onLendChanged(() => void queryClient.invalidateQueries({ queryKey: computerUseRunsElsewhereQueryKey })) : undefined),
		[ownsPoll, queryClient],
	);
	const status = useQuery({
		queryKey: computerUseRunsElsewhereQueryKey,
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/computer-use/status", {
				params: { query: { summary: true } },
			});
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		enabled,
		refetchInterval: ownsPoll ? RUNS_ELSEWHERE_POLL_MS : false,
		retry: false,
	});
	return enabled && Boolean(status.data?.runsOn);
}
