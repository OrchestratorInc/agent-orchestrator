import type { TFunction } from "i18next";
import { CloudCpAuthError, CloudCpError } from "./cloud-cp/errors";

export type CloudErrorCopy = {
	/** One sentence a person can act on. */
	summary: string;
	/** The control plane's own words, code and request id, for a disclosure or a bug report. */
	detail?: string;
	/** Whether trying the same action again can succeed. */
	retryable: boolean;
};

// Known codes identify the reason before the HTTP status does.
// Anything that is not a CloudCpError keeps its own
// message: those come from this app and already say what happened.
export function describeCloudError(error: unknown, t: TFunction, fallback: string): CloudErrorCopy {
	if (!(error instanceof CloudCpError)) {
		return { summary: error instanceof Error && error.message ? error.message : fallback, retryable: false };
	}
	const detail = [
		error.message,
		error.code ? `code: ${error.code}` : undefined,
		error.status ? `status: ${error.status}` : undefined,
		error.requestId ? `request: ${error.requestId}` : undefined,
	].filter(Boolean).join("\n");
	const copy = (summary: string, retryable: boolean): CloudErrorCopy => ({ summary, detail, retryable });
	if (error.code === "WORKSPACE_FILE_STALE") return copy(t("cloudError.conflict"), true);
	if (["WORKER_SLOTS_FULL", "ORCHESTRATOR_SLOTS_FULL", "SESSION_LIMIT_REACHED", "NO_RESETS_LEFT", "WEEKLY_LIMIT_REACHED", "WINDOW_LIMIT_REACHED"].includes(error.code ?? "")) {
		return copy(error.message.trim() || t("cloud.planLimit.title"), false);
	}
	if (["WORKER_STARTING", "WORKER_UNAVAILABLE", "INTERFACE_TRANSITION_IN_PROGRESS"].includes(error.code ?? "") && error.message.trim()) return copy(error.message, true);
	if (error instanceof CloudCpAuthError || error.status === 401) return copy(t("cloudError.signedOut"), false);
	if (error.status === 0) return copy(t("cloudError.unreachable"), true);
	if (error.status === 403) return copy(t("cloudError.forbidden"), false);
	if (error.code === "not_found") return copy(t("cloudError.notFound"), true);
	if (error.status >= 500) return copy(t("cloudError.server"), true);
	if (error.message.trim()) return copy(error.message, error.status !== 422);
	if (error.status === 404) return copy(t("cloudError.notFound"), true);
	if (error.status === 409) return copy(t("cloudError.conflict"), true);
	if (error.status === 429) return copy(t("cloudError.rateLimited"), true);
	return copy(fallback, true);
}
