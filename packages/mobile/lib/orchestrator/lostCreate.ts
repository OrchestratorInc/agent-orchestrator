import { getProjects, setOrchestratorAgent, setOrchestratorIdentity, type NewOrchestratorInput } from "../api";
import type { ServerConfig } from "../config";

export type Made = { name: string; look: string; objective: string };
/** A Create whose answer never came: the machine may have made it all the same. `agent` is what it is known to run, unless a later change of it went unanswered. */
export type LostCreate = Made & { known: ReadonlySet<string>; projectId?: string; agent?: NewOrchestratorInput["agent"]; agentUnconfirmed?: boolean };

/** The orchestrator a lost Create made; undefined when it made none. */
async function findCreated(config: ServerConfig, lost: LostCreate): Promise<string | undefined> {
	return (await getProjects(config)).find((project) => project.rootManaged && !lost.known.has(project.id) &&
		(project.identity?.name || project.name) === lost.name && project.identity?.color === lost.look && (project.identity?.objective ?? "") === lost.objective)?.id;
}

/**
 * Finds the orchestrator a lost Create made and gives it what is entered now: its name, look and objective, then its agent.
 * Each step is kept as soon as it is known, since its answer can be lost too; the agent only once the machine took it.
 */
export async function recoverLostCreate(config: ServerConfig, lost: LostCreate, wanted: Made, agent: NewOrchestratorInput["agent"], keep: (lost: LostCreate) => void): Promise<string | undefined> {
	const projectId = lost.projectId ?? await findCreated(config, lost);
	if (!projectId) return undefined;
	const found = { ...lost, projectId };
	if (lost.projectId || wanted.name !== lost.name || wanted.look !== lost.look || wanted.objective !== lost.objective) {
		// Kept first: this answer can be lost too, and then its old look no longer finds it.
		keep(found);
		await setOrchestratorIdentity(config, projectId, { name: wanted.name, color: wanted.look, objective: wanted.objective });
	}
	if (lost.agentUnconfirmed || JSON.stringify(lost.agent) !== JSON.stringify(agent)) {
		keep({ ...found, agentUnconfirmed: true });
		await setOrchestratorAgent(config, projectId, agent);
		keep({ ...found, agent, agentUnconfirmed: false });
	}
	return projectId;
}
