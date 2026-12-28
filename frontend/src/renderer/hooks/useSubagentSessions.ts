import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import type { SubagentSession } from "../components/chat/subagent-team";
import { clientForSessionHost } from "../lib/host-clients";
import { workspaceQueryKeyForHost } from "./useWorkspaceQuery";

const NONE: ReadonlyMap<string, SubagentSession> = new Map();
const hostsWithoutSubagents = new Set<string>();

/** The subagents a session started, by session id, or undefined until they are first read. The workspace list leaves them out. */
export function useSubagentSessions(
	parentSessionId: string | undefined,
	hostId?: string,
): ReadonlyMap<string, SubagentSession> | undefined {
	const { data, isError } = useQuery({
		queryKey: [...workspaceQueryKeyForHost(hostId), "subagents", parentSessionId],
		queryFn: async ({ signal }) => {
			if (hostsWithoutSubagents.has(hostId ?? "")) return [];
			const { data, error, response } = await clientForSessionHost(hostId).GET("/api/v1/sessions", {
				params: { query: { kind: "subagent", parentSessionId } },
				signal,
			});
			// A host too old to have subagents refuses the filter.
			if (response?.status === 400) {
				hostsWithoutSubagents.add(hostId ?? "");
				return [];
			}
			if (error) throw error;
			return data?.sessions ?? [];
		},
		enabled: Boolean(parentSessionId),
	});
	return useMemo(() => (data ? new Map(data.map((session) => [session.id, session])) : isError ? NONE : undefined), [data, isError]);
}
