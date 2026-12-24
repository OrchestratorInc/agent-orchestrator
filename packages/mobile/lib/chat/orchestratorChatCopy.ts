/**
 * An orchestrator's chat in orchestration terms, worded as on the desktop. It
 * starts workers rather than doing the task itself, so its empty chat asks for
 * work for them, and for its first task while the project has no workers yet.
 * A worker's chat keeps the default copy (undefined).
 */
export function orchestratorEmptyHeading(orchestrator: { hasWorkers: boolean } | undefined): string | undefined {
	if (!orchestrator) return undefined;
	return orchestrator.hasWorkers ? "What should your agents work on?" : "Give your orchestrator its first task";
}

/** The idle composer's placeholder in an orchestrator's chat. */
export function orchestratorIdlePlaceholder(isOrchestrator: boolean, conversationEmpty: boolean): string | undefined {
	if (!isOrchestrator) return undefined;
	return conversationEmpty ? "Describe a task, or several at once" : "Message the orchestrator…";
}
