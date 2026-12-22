import { useQuery } from "@tanstack/react-query";

export function useLoopbackReach(hostId?: string): boolean | undefined {
	return useQuery({
		queryKey: ["loopback-reach", hostId],
		queryFn: () => Promise.reject(new Error("Online services are unavailable.")),
		enabled: Boolean(hostId),
		staleTime: 60_000,
		refetchInterval: (query) => (query.state.data === false ? 60_000 : false),
	}).data;
}
