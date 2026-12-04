import { useQuery } from "@tanstack/react-query";
import { computerUseRemoteQueryKey, fetchComputerUseRemote } from "../lib/computer-use-remote";

// "Run computer use on" changes from this app, which updates the shared query
// at once; the poll only catches a change made elsewhere, such as the desktop
// app clearing a removed host.
const RUNS_ELSEWHERE_POLL_MS = 30_000;

/**
 * Whether "Run computer use on" names another computer. While it does, this
 * computer's chats make computer-use calls even with "Let agents use this
 * computer" off or no Cua Driver here, so their timelines are live too.
 */
export function useComputerUseRunsElsewhere(enabled: boolean): boolean {
	const remote = useQuery({
		queryKey: computerUseRemoteQueryKey,
		queryFn: fetchComputerUseRemote,
		enabled,
		refetchInterval: enabled ? RUNS_ELSEWHERE_POLL_MS : false,
		retry: false,
	});
	return enabled && Boolean(remote.data?.target);
}
