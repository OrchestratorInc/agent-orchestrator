import { useQueryClient } from "@tanstack/react-query";
import { agentReadinessQueryOptions, useAgentReadinessQuery } from "./useAgentReadinessQuery";
import { settingsQueryOptions, useSettings } from "./useSettings";
import { buildRankedAgentOptions, DEFAULT_AGENT_PRIORITY_RANK, isReadyAgent, type AgentInfo } from "../lib/agent-select-options";
import { pickStandaloneAgent } from "../lib/settings-defaults";
import { readTaskComposerPreferences } from "../lib/task-composer-preferences";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";

/**
 * The agent a new bot runs, for its home session and its workers: what New
 * Task preselects for a task without a project (the Settings default agent if
 * it is ready, else the last agent the user picked if it is, else the first
 * ready one by rank), kept to agents that run in Chat, because a bot's
 * sessions are always chats. Empty when no ready agent runs in Chat.
 */
export function pickDefaultBotAgent({ agents, settingsAgent, lastAgent, chatHarnesses }: {
	agents: readonly AgentInfo[] | undefined;
	settingsAgent?: string;
	lastAgent?: string;
	chatHarnesses: readonly string[];
}): string {
	if (!agents) return "";
	const runsInChat = (agent: AgentInfo) => chatHarnesses.includes(agent.id);
	const available = (id: string) => agents.some((agent) => agent.id === id && isReadyAgent(agent) && runsInChat(agent));
	const fallback = buildRankedAgentOptions({ agents: [...agents], priorityRank: DEFAULT_AGENT_PRIORITY_RANK, fallbackAgents: [], filter: runsInChat })
		.find(isReadyAgent)?.id ?? "";
	return pickStandaloneAgent({ settingsAgent, lastAgent, available, fallback });
}

/**
 * The default bot agent as now known, and `resolve`, which waits for agent
 * readiness and settings when they have not loaded yet, so a create started
 * early never reads "no agent" from data that is only still on its way.
 */
export function useDefaultBotAgent(enabled = true): { agent: string; loading: boolean; resolve: () => Promise<string> } {
	const queryClient = useQueryClient();
	const agents = useAgentReadinessQuery(enabled);
	const { settings } = useSettings();
	const pick = (readiness: readonly AgentInfo[] | undefined, current: typeof settings) =>
		pickDefaultBotAgent({
			agents: readiness,
			settingsAgent: current?.standaloneDefault?.agent,
			lastAgent: readTaskComposerPreferences(STANDALONE_WORKSPACE_ID)?.lastAgent,
			chatHarnesses: current?.chatHarnesses ?? [],
		});
	const agent = pick(agents.data?.agents, settings);
	const resolve = async () => {
		if (agent) return agent;
		const [readiness, current] = await Promise.all([
			agents.data ?? queryClient.fetchQuery({ ...agentReadinessQueryOptions, queryFn: () => agentReadinessQueryOptions.queryFn() }),
			settings ?? queryClient.fetchQuery(settingsQueryOptions()),
		]);
		return pick(readiness?.agents, current);
	};
	return { agent, loading: agents.isLoading || !settings, resolve };
}

/** Bot settings that run the agent for the home session and the workers. */
export function botAgentSettings(agent: string) {
	return { version: 1, orchestrator: { agent }, worker: { agent } };
}
