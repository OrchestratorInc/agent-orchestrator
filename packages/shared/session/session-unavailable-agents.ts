/** Agents whose every session start is refused, with the status pickers show. */
export const SESSION_UNAVAILABLE_AGENTS: ReadonlyMap<string, string> = new Map([
	["freebuff", "Can't start yet"],
]);

export function canStartSessions(agentId: string): boolean {
	return !SESSION_UNAVAILABLE_AGENTS.has(agentId);
}
