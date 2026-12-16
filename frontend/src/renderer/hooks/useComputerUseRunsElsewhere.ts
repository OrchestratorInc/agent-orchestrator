import { useQuery } from "@tanstack/react-query";
import { apiClient } from "../lib/api-client";
import { apiErrorException } from "../lib/api-error-exception";

const RUNS_ELSEWHERE_POLL_MS = 30_000;

/**
 * Whether another computer serves this computer's computer-use steps. While
 * one does, this computer's chats make computer-use calls even with "Let
 * agents use this computer" off or no Cua Driver here, so their timelines are
 * live too.
 */
export function useComputerUseRunsElsewhere(enabled: boolean): boolean {
	const status = useQuery({
		queryKey: ["computer-use", "status"],
		queryFn: async () => {
			const { data, error } = await apiClient.GET("/api/v1/computer-use/status");
			if (error || !data) throw apiErrorException(error);
			return data;
		},
		enabled,
		refetchInterval: enabled ? RUNS_ELSEWHERE_POLL_MS : false,
		retry: false,
	});
	return enabled && Boolean(status.data?.runsOn);
}
