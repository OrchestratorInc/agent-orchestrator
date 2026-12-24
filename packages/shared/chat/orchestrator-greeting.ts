/**
 * The daemon and AO Cloud ask a new orchestrator to open its own chat with a
 * note whose client message id starts with this (orchestratorv2.GreetingMessagePrefix).
 * No chat shows the note: the orchestrator's reply is its first message.
 */
const ORCHESTRATOR_GREETING_PREFIX = "orchestrator-greeting:";

/** Starts the note's last line; the rest of it is the hello to show while the orchestrator cannot reply (orchestratorv2.GreetingFallbackLead). */
const FALLBACK_LEAD = "If you cannot reply yet, Orchestrator shows the user this hello for you: ";

/** Whether a message is the hidden note that asks a new orchestrator to greet. */
export function isOrchestratorGreetingNote(message: { clientMessageId?: string; origin?: string }): boolean {
	return message.origin !== "human" && Boolean(message.clientMessageId?.startsWith(ORCHESTRATOR_GREETING_PREFIX));
}

/** The hello a greeting note quotes for when its turn cannot run, if it has one. */
export function orchestratorFallbackGreeting(note: string): string | undefined {
	const line = note.slice(note.lastIndexOf("\n") + 1);
	return line.startsWith(FALLBACK_LEAD) ? line.slice(FALLBACK_LEAD.length).trim() || undefined : undefined;
}
