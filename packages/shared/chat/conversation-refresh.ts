// When a daemon change event makes an open chat read its conversation again.
// Shared by the desktop's event transport and the mobile chat screen, so the
// two apps leave "Starting the agent…" on the same events.

/** A controller that is ready or working: its chat learns every change through events naming its conversation. */
export function chatControllerSettled(state: string | undefined): boolean {
	return state === "ready" || state === "busy";
}

/** A session update that names only the session (usage bookkeeping, cleanup facts, agent-switch rows). */
export function idOnlySessionUpdate(payload: Record<string, unknown> | undefined): boolean {
	return payload !== undefined && Object.keys(payload).every((key) => key === "id" || key === "sessionId");
}

/**
 * Whether a `session_updated` event without a conversationId refreshes the
 * session's open chat.
 *
 * Async chat startup changes the session's provisionState but emits no
 * conversationId, and the controller turning ready writes nothing of its own:
 * whichever session update follows is what lets an open chat leave
 * "connecting". An orchestrator, which starts without a prompt, gets no other
 * event at all. Once the chat is ready or working, an id-only update changes
 * nothing in it, and re-reading for each one reloaded the chat every few seconds.
 */
export function sessionUpdateRefreshesChat(payload: Record<string, unknown> | undefined, controllerState: string | undefined): boolean {
	return !idOnlySessionUpdate(payload) || !chatControllerSettled(controllerState);
}
