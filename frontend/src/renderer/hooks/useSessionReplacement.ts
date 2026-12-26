import { apiErrorCode, apiErrorDetails } from "../lib/api-client";

/** Resume failure codes where another resume try or a stop choice cannot help. */
const REPLACEABLE_CODES = new Set([
	"CHAT_RECOVERY_INCONCLUSIVE",
	"CHAT_RESUME_FAILED",
	"CHAT_DRIVER_UNAVAILABLE",
	"CHAT_DRIVER_INCOMPATIBLE",
	"CHAT_HOST_STOP_FAILED",
]);

/**
 * A failed resume that no stop choice can fix. The user can then start a new
 * session in the same worktree. Sign-in and "open in another app" failures are
 * not here: the user fixes those and resumes.
 */
export function resumeCanReplace(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const code = (error as { code?: unknown }).code ?? apiErrorCode(error);
	if (typeof code !== "string" || !REPLACEABLE_CODES.has(code)) return false;
	const canStopHost =
		(error as { canStopHost?: unknown }).canStopHost === true || apiErrorDetails(error)?.canStopHost === true;
	return !canStopHost;
}
