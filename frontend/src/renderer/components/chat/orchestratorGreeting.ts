/**
 * The daemon asks a new orchestrator to open its own chat with a note whose
 * client message id starts with this (OrchestratorGreetingMessagePrefix in the
 * session service). The chat never shows the note: the orchestrator's reply is
 * its first message.
 */
const ORCHESTRATOR_GREETING_PREFIX = "orchestrator-greeting:";

/** Whether a message is the hidden note that asks a new orchestrator to greet. */
export function isOrchestratorGreetingNote(message: { clientMessageId?: string; origin?: string }): boolean {
	return message.origin !== "human" && Boolean(message.clientMessageId?.startsWith(ORCHESTRATOR_GREETING_PREFIX));
}
