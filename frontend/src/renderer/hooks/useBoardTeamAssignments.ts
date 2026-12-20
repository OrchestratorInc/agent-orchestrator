import { useQueries } from "@tanstack/react-query";
import type { TeamState } from "../components/TeamView";
import { teamQueryOptions, type TeamProject } from "../lib/team-api";

export function boardTeamAssignments(teams: Array<{ projectId: string; state: TeamState }>) {
	const result = new Map<string, { parentSessionId?: string; missions: Array<{ id: string; objective: string; status: string }> }>();
	for (const { projectId, state } of teams) {
		if (!state.enabled) continue;
		const agents = new Map(state.agents.map((agent) => [agent.id, agent]));
		for (const agent of state.agents) {
			if (!agent.session_id) continue;
			const parent = agent.parent ? agents.get(agent.parent) : undefined;
			result.set(`${projectId}:${agent.session_id}`, {
				parentSessionId: parent?.session_id ?? undefined,
				missions: state.missions.filter((mission) => mission.status !== "approved" && (
					mission.supervisor === agent.id || mission.orchestrator === agent.id || mission.workers?.includes(agent.id)
				)).map(({ id, objective, status }) => ({ id, objective, status })),
			});
		}
	}
	return result;
}

export function useBoardTeamAssignments(projects: TeamProject[]) {
	const queries = useQueries({ queries: projects.map(teamQueryOptions) });
	return boardTeamAssignments(queries.flatMap((query, index) => query.data ? [{ projectId: projects[index].id, state: query.data }] : []));
}
