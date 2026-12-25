/**
 * The daemon asks a new orchestrator to open its own chat with a note whose
 * client message id starts with this (OrchestratorGreetingMessagePrefix in the
 * session service). The chat never shows the note: the orchestrator's reply is
 * its first message.
 */
const ORCHESTRATOR_GREETING_PREFIX = "orchestrator-greeting:";
/** How the note begins (orchestratorv2.Greeting). One that moved with its orchestrator has no client message id. */
const ORCHESTRATOR_GREETING_TEXT = "The user just made you in Orchestrator and opened your chat. This note is hidden from them";

/** Whether a message is the hidden note that asks a new orchestrator to greet. */
export function isOrchestratorGreetingNote(message: { clientMessageId?: string; origin?: string; text?: string }): boolean {
	return message.origin !== "human" &&
		Boolean(message.clientMessageId?.startsWith(ORCHESTRATOR_GREETING_PREFIX) || message.text?.startsWith(ORCHESTRATOR_GREETING_TEXT));
}
