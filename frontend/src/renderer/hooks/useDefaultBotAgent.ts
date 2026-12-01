import { useAgentReadinessQuery } from "./useAgentReadinessQuery";
import { useSettings } from "./useSettings";
import { buildRankedAgentOptions, DEFAULT_AGENT_PRIORITY_RANK, isReadyAgent, type AgentInfo } from "../lib/agent-select-options";
import { readTaskComposerPreferences } from "../lib/task-composer-preferences";
import { STANDALONE_WORKSPACE_ID } from "../types/workspace";

/**
 * The agent a new bot runs, for its home session and its workers: what New
 * Task preselects for a task without a project (the last agent the user
 * picked if it is ready, else the first ready one by rank), kept to agents
 * that run in Chat, because a bot's sessions are always chats. Empty when no
 * ready agent runs in Chat.
 */
export function pickDefaultBotAgent({ agents, lastAgent, chatHarnesses }: {
	agents: readonly AgentInfo[] | undefined;
	lastAgent?: string;
	chatHarnesses: readonly string[];
}): string {
	if (!agents) return "";
	const runsInChat = (agent: AgentInfo) => chatHarnesses.includes(agent.id);
	const remembered = agents.find((agent) => agent.id === lastAgent);
	if (remembered && isReadyAgent(remembered) && runsInChat(remembered)) return remembered.id;
	return buildRankedAgentOptions({ agents: [...agents], priorityRank: DEFAULT_AGENT_PRIORITY_RANK, fallbackAgents: [], filter: runsInChat })
		.find(isReadyAgent)?.id ?? "";
}

export function useDefaultBotAgent(enabled = true): { agent: string; loading: boolean } {
	const agents = useAgentReadinessQuery(enabled);
	const { settings } = useSettings();
	const agent = pickDefaultBotAgent({
		agents: agents.data?.agents,
		lastAgent: readTaskComposerPreferences(STANDALONE_WORKSPACE_ID)?.lastAgent,
		chatHarnesses: settings?.chatHarnesses ?? [],
	});
	return { agent, loading: agents.isLoading || !settings };
}

/** Bot settings that run the agent for the home session and the workers. */
export function botAgentSettings(agent: string) {
	return { version: 1, orchestrator: { agent }, worker: { agent } };
}
