import { useQueries } from "@tanstack/react-query";
import type { TeamState } from "../components/TeamView";
import { sessionUiKey } from "../lib/hosts";
import { teamQueryOptions, type TeamProject } from "../lib/team-api";

/**
 * Enabled team states for sidebar hierarchy, keyed by host and project. Projects
 * without a team (or with a failed/pending query) are absent: the sidebar
 * falls back to its existing ordering there. Shares the team query cache
 * with the board and teams views.
 */
export function useSidebarTeams(projects: TeamProject[]): Map<string, TeamState> {
	const queries = useQueries({
		queries: projects.map(teamQueryOptions),
	});
	return new Map(
		queries.flatMap((query, index) => {
			const { id, hostId } = projects[index];
			return query.data?.enabled ? [[sessionUiKey(id, hostId), query.data] as const] : [];
		}),
	);
}
