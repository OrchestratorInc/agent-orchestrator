import { useQuery } from "@tanstack/react-query";
import { clientForSessionHost } from "../lib/host-clients";
import { isChatApprovalMode, type ApprovalMode } from "../types/conversation";

/**
 * The permission modes each asked chat agent runs in, strictest first, and why
 * an agent whose Chat check failed has none, as the daemon reports them
 * without starting anything.
 */
export type ChatPermissionModes = {
	modes: Map<string, ApprovalMode[]>;
	unavailable: Map<string, string>;
};

/** The permission modes the picked chat agent runs in, strictest first, as the daemon reports them without starting anything. */
export function useChatPermissionModesQuery(hostId: string | undefined, pendingHarness: string | undefined) {
	return useQuery({
		queryKey: ["chat-permission-modes", hostId ?? "", pendingHarness ?? ""],
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/agents/chat/permission-modes", {
				params: { query: { agents: pendingHarness ?? "" } },
			});
			if (error) throw error;
			return {
				modes: new Map(data.agents.map((entry) => [entry.agent, entry.modes.filter((mode): mode is ApprovalMode => isChatApprovalMode(entry.agent, mode))])),
				unavailable: new Map((data.unavailable ?? []).map((entry) => [entry.agent, entry.reason])),
			} satisfies ChatPermissionModes;
		},
		enabled: Boolean(pendingHarness),
		staleTime: 60_000,
		// An agent whose check failed is left out with its reason; ask again for about
		// half a minute, since a check that failed while the agent was busy updating
		// or signing in can pass on the next try.
		refetchInterval: (query) => pendingHarness && query.state.data && !query.state.data.modes.has(pendingHarness) && query.state.dataUpdateCount < 10 ? 3_000 : false,
	});
}

/** Existing Chat switches consume the catalog; new launches also need its loading state. */
export function useChatPermissionModes(hostId: string | undefined, pendingHarness: string | undefined) {
	return useChatPermissionModesQuery(hostId, pendingHarness).data;
}
