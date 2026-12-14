import { queryOptions } from "@tanstack/react-query";
import type { TeamState } from "../components/TeamView";
import { apiErrorMessage } from "./api-client";
import { clientForSessionHost } from "./host-clients";
import { sessionUiKey } from "./hosts";

export type TeamProject = { id: string; hostId?: string };

export function teamQueryOptions({ id, hostId }: TeamProject) {
	return queryOptions({
		queryKey: ["project-team", sessionUiKey(id, hostId)],
		refetchInterval: 3000,
		queryFn: async () => {
			const { data, error } = await clientForSessionHost(hostId).GET("/api/v1/projects/{projectId}/team", {
				params: { path: { projectId: id } },
			});
			if (error) throw new Error(apiErrorMessage(error));
			return data?.result as TeamState;
		},
	});
}
