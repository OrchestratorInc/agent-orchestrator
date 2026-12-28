import type { TFunction } from "i18next";
import { CloudCpAuthError, CloudCpError, statusOnlyCloudCpMessage } from "./cloud-cp/errors";

export type CloudErrorCopy = {
	/** One sentence a person can act on. */
	summary: string;
	/** The control plane's own words, code and request id, for a disclosure or a bug report. */
	detail?: string;
	/** Whether trying the same action again can succeed. */
	retryable: boolean;
};

/** The control plane's refusals for a plan limit reached: full slots, total sessions, usage window or week. */
export const PLAN_LIMIT_CODES: readonly string[] = ["WORKER_SLOTS_FULL", "ORCHESTRATOR_SLOTS_FULL", "SESSION_LIMIT_REACHED", "NO_RESETS_LEFT", "WEEKLY_LIMIT_REACHED", "WINDOW_LIMIT_REACHED"];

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
	// The client's "failed with status N" stands in for a missing message; it is
	// not the server's reason.
	const ownMessage = error.message.trim() !== "" && error.message !== statusOnlyCloudCpMessage(error.status);
	if (error.code === "WORKSPACE_FILE_STALE") return copy(t("cloudError.conflict"), true);
	if (error.code === "TURN_FINISHED" || error.code === "turn_finished" || error.code === "STALE_TURN") return copy(t("cloudError.turnFinished"), false);
	if (PLAN_LIMIT_CODES.includes(error.code ?? "")) {
		return copy(ownMessage ? error.message : t("cloud.planLimit.title"), false);
	}
	if (["WORKER_STARTING", "WORKER_UNAVAILABLE", "INTERFACE_TRANSITION_IN_PROGRESS"].includes(error.code ?? "") && ownMessage) return copy(error.message, true);
	if (error instanceof CloudCpAuthError || error.status === 401) return copy(t("cloudError.signedOut"), false);
	if (error.status === 0) return copy(t("cloudError.unreachable"), true);
	// A refusal's own reason (a shared session, a role) says better than a
	// generic "ask an admin" what to do next.
	if (error.status === 403) return copy(ownMessage ? error.message : t("cloudError.forbidden"), false);
	if (error.code === "not_found") return copy(t("cloudError.notFound"), true);
	if (error.status >= 500) return copy(t("cloudError.server"), true);
	// The control plane's own words, when it sent any: they name the reason
	// (a busy worker, a full slot, a moved branch) better than the status can.
	if (ownMessage) return copy(error.message, error.status !== 422);
	if (error.status === 404) return copy(t("cloudError.notFound"), true);
	if (error.status === 409) return copy(t("cloudError.conflict"), true);
	if (error.status === 429) return copy(t("cloudError.rateLimited"), true);
	return copy(fallback, true);
}
