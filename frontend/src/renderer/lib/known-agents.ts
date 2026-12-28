import type { components } from "../../api/schema";
import { isConfirmedAgent } from "./agent-select-options";

type Snapshot = components["schemas"]["AgentReadinessSnapshot"];
type KnownState = "authorized" | "not_applicable" | "configured";

const STORAGE_KEY = "ao.agents.known.v1";

function isKnownState(value: unknown): value is KnownState {
	return value === "authorized" || value === "not_applicable" || value === "configured";
}

function readKnownAgents(): Record<string, KnownState> {
	try {
		const saved: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
		if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
		return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, KnownState] => isKnownState(entry[1])));
	} catch {
		return {};
	}
}

/** Saves the agents a check found installed and signed in, and drops those it found missing or signed out. */
export function rememberKnownAgents(agents: readonly Snapshot[]): void {
	const known = readKnownAgents();
	const before = JSON.stringify(known);
	for (const agent of agents) {
		const state = agent.authentication.state;
		if (isConfirmedAgent(agent) && isKnownState(state)) known[agent.id] = state;
		else if (agent.installation.state === "not_installed" || state === "unauthorized") delete known[agent.id];
	}
	const after = JSON.stringify(known);
	if (after === before) return;
	try {
		window.localStorage.setItem(STORAGE_KEY, after);
	} catch {
		// A full or blocked store only means the next start waits for the checks.
	}
}

/** Fills in what the last checks found for agents whose checks have not completed. */
export function withKnownAgents(agents: Snapshot[]): Snapshot[] {
	const known = readKnownAgents();
	return agents.map((agent) => {
		const state = known[agent.id];
		const unanswered = agent.installation.state === "unknown" ||
			(agent.installation.state === "installed" && agent.authentication.state === "unknown" && agent.authentication.checkedAt === null);
		if (!state || !unanswered) return agent;
		return {
			...agent,
			installation: { ...agent.installation, state: "installed" },
			authentication: { ...agent.authentication, state },
		};
	});
}

/** Whether the daemon has yet to finish its first check of this agent since it started. */
export function awaitsFirstCheck(agent: Snapshot): boolean {
	return agent.installation.attemptedAt === null ||
		(agent.installation.state === "installed" && agent.authentication.attemptedAt === null);
}

/** Whether a first check has yet to give an answer: it has not run, or it failed and the daemon will retry it. */
export function lacksFirstAnswer(agent: Snapshot): boolean {
	return agent.installation.checkedAt === null ||
		(agent.installation.state === "installed" && agent.authentication.checkedAt === null);
}
