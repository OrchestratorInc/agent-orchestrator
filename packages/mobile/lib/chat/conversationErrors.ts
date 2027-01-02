import { daemonDetail, userFacingError } from "../connectionError";

export function conversationErrorCode(error: unknown): string | undefined {
	if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
	const code = String(error.code ?? "").trim();
	return code || undefined;
}

/** Another client answered first; let the caller refresh the approval card. */
export async function ignoreStaleApproval(answer: () => Promise<void>): Promise<void> {
	try {
		await answer();
	} catch (error) {
		if (typeof error !== "object" || error === null || !("status" in error) || error.status !== 409 ||
			conversationErrorCode(error) !== "CHAT_REQUEST_NOT_PENDING") throw error;
	}
}

export function conversationErrorIsPermanent(code: string | undefined, reviewer = false): boolean {
	if (!code) return false;
	if (reviewer && code === "CHAT_CONTROLLER_NOT_READY") return false;
	return new Set([
		"SESSION_MODE_MISMATCH",
		"SESSION_NOT_FOUND",
		"SESSION_MODE_UNSUPPORTED",
		"CHAT_DRIVER_UNAVAILABLE",
		"CHAT_DRIVER_INCOMPATIBLE",
		"CHAT_AGENT_UPDATE_REQUIRED",
		"CHAT_AUTH_REQUIRED",
		"CHAT_RESUME_FAILED",
		"CHAT_CONTROLLER_NOT_READY",
	]).has(code);
}

/** Stable, user-actionable copy for conversation protocol failures. */
export function conversationActionError(error: unknown): string {
	const code = conversationErrorCode(error);
	switch (code) {
		case "CHAT_NO_ACTIVE_TURN": return "The turn finished before this guidance landed. Queue it as a new message instead.";
		case "CHAT_STEER_UNSUPPORTED": return "This agent cannot take guidance while it is working. Queue a new message instead.";
		case "CHAT_STEER_TEXT_REQUIRED": return "Enter guidance before steering the running turn.";
		case "CHAT_TURN_NOT_STEERABLE": return `${daemonDetail(error) ?? "This turn cannot be steered right now."} Try again when it finishes, or queue a new message.`;
		case "CHAT_COMPACTION_BUSY": return "Stop the current turn before compacting history.";
		case "CHAT_COMPACTION_UNSUPPORTED": return "This agent cannot compact its history.";
		case "CHAT_MCP_RELOAD_UNSUPPORTED": return "This agent cannot reload its MCP servers.";
		case "CHAT_TURN_RUNNING": return "Stop the current turn before rolling back conversation history.";
		case "CHAT_TURN_NOT_ROLLBACKABLE": return "That turn never reached the agent, so there is nothing to roll back.";
		case "CHAT_ROLLBACK_UNSUPPORTED": return "This agent cannot roll back conversation history.";
		case "CHAT_TURN_NOT_FOUND": return "That turn is no longer in this conversation. Refresh and choose another turn.";
		case "CHAT_REQUEST_NOT_PENDING": return "This request was already answered or is no longer waiting. Refresh the conversation.";
		case "CHAT_DECISION_NOT_OFFERED": return "That choice is no longer available. Refresh the conversation and choose an offered answer.";
		case "CHAT_CONFIG_OPTION_INVALID": return "The provider no longer accepts that setting. Refresh its controls and choose again.";
		case "CHAT_CONFIG_OPTION_VALUE_REQUIRED": return "Choose a value for that provider setting.";
		case "CHAT_APPROVAL_MODE_INVALID": return "The provider does not accept that approval mode.";
		case "CHAT_DECISION_REQUIRED": return "Choose one of the provider's approval options.";
		case "CHAT_INPUT_ACTION_INVALID": return "That response is not available for this request.";
		case "CHAT_INPUT_CONTENT_INVALID": return "The provider rejected the submitted form. Check the fields and try again.";
		case "CHAT_RENAME_UNSUPPORTED": return "This agent does not support conversation titles.";
		case "CHAT_TITLE_REQUIRED": return "Enter a conversation title.";
		case "CHAT_CONTROLLER_NOT_READY": return "The agent controller is not running. Resume it before trying again.";
		case "CHAT_AUTH_REQUIRED": return "Sign in with the agent CLI on the Orchestrator host, then resume this session.";
		case "CHAT_DRIVER_UNAVAILABLE": return "The agent CLI is unavailable on the Orchestrator host. Install it or open the worktree shell.";
		case "CHAT_AGENT_UPDATE_REQUIRED": return `${daemonDetail(error) ?? "The installed agent CLI is too old for Orchestrator Chat."} Then resume this session.`;
		case "CHAT_DRIVER_INCOMPATIBLE": return "The installed agent CLI is not compatible with Orchestrator Chat. Update it, then resume this session.";
		case "CHAT_RESUME_FAILED": return "Orchestrator could not resume this agent. The conversation and worktree are preserved.";
		case "CHAT_PROVIDER_REFUSED": return daemonDetail(error) ?? "The provider refused this action.";
		case "CHAT_EDIT_BUSY": return "Stop the current turn before editing an earlier message.";
		case "CHAT_EDIT_UNSUPPORTED": return "This agent cannot branch an earlier message.";
		case "CHAT_EDIT_TURN_INVALID": return "That message can no longer be edited. Refresh the conversation.";
		case "CHAT_EDIT_REJECTED": return "Your machine did not accept the edit. Nothing was sent.";
		case "CHAT_EDIT_IDEMPOTENCY_CONFLICT": return "That send was tied to a different edit. Send again to retry.";
		case "CHAT_EDIT_UNCERTAIN": return "Your machine may already have the edit. Send again to check safely; it will not be sent twice.";
		default: return userFacingError(error);
	}
}

/** Refusals after which a fresh edit attempt cannot duplicate the one refused. */
export function editRefusedDefinitively(code: string | undefined): boolean {
	return code === "CHAT_EDIT_REJECTED" || code === "CHAT_EDIT_UNSUPPORTED" || code === "CHAT_EDIT_BUSY" ||
		code === "CHAT_EDIT_TURN_INVALID" || code === "CHAT_EDIT_IDEMPOTENCY_CONFLICT";
}

const UNSUPPORTED: Record<"steer" | "compact" | "mcp" | "retry", readonly string[]> = {
	steer: ["CHAT_STEER_UNSUPPORTED"],
	compact: ["CHAT_COMPACTION_UNSUPPORTED"],
	mcp: ["CHAT_MCP_RELOAD_UNSUPPORTED"],
	// A computer from before the retry route answers that it has none.
	retry: ["CHAT_RETRY_UNSUPPORTED", "ROUTE_NOT_FOUND"],
};

export function conversationActionUnsupported(action: keyof typeof UNSUPPORTED, code?: string): boolean {
	return code !== undefined && UNSUPPORTED[action].includes(code);
}
