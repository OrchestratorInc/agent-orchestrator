import { useQuery } from "@tanstack/react-query";
import { clientForSessionHost } from "../lib/host-clients";

/** Which of `agents` cannot start a chat on the host (a missing adapter), or undefined until the daemon has checked. */
export function useChatUnavailableAgents(agents: readonly string[], hostId: string | undefined, enabled: boolean): ReadonlySet<string> | undefined {
	return useQuery({
		queryKey: ["chat-unavailable-agents", hostId ?? "", agents.join(",")],
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/agents/chat/unavailable", {
				params: { query: { agents: agents.join(",") } },
			});
			if (error) throw error;
			return new Set(data.agents.map((entry) => entry.agent));
		},
		enabled,
		staleTime: 60_000,
	}).data;
}
