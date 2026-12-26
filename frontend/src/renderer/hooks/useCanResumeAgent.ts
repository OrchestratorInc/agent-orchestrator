import {
	interfaceTransitionIsActive,
	type SessionInterfaceTransition,
	useSessionInterfaceTransitionStatus,
} from "./useSessionInterfaceTransition";
import { sessionAgentExited, sessionIsActive, type WorkspaceSession } from "../types/workspace";
import { apiErrorCode, apiErrorDetails, apiErrorMessage } from "../lib/api-client";
import { appI18n } from "../i18n";
import { clientForSessionHost } from "../lib/host-clients";

const resumesInFlight = new Map<string, Promise<void>>();

export function resumeAgentErrorMessage(error: unknown, status?: number): string {
	switch (apiErrorCode(error)) {
		case "AGENT_NOT_EXITED": return appI18n.t("inspector.resumeAlreadyRunning");
		case "AGENT_RESUME_IN_PROGRESS": return appI18n.t("inspector.resumeInProgress");
		case "CHAT_RESUME_FAILED": return appI18n.t("inspector.resumeSavedConversationFailed");
		case "CHAT_AUTH_REQUIRED":
		case "AGENT_AUTH_REQUIRED": return appI18n.t("inspector.resumeAuthRequired");
		case "CHAT_RECOVERY_INCONCLUSIVE": {
			const details = apiErrorDetails(error);
			if (details?.reason === "host_unreachable") {
				const pid = typeof details.hostPid === "number" ? details.hostPid : undefined;
				return pid === undefined
					? appI18n.t("inspector.resumeHostUnreachable")
					: appI18n.t("inspector.resumeHostUnreachablePid", { pid });
			}
			return appI18n.t("inspector.resumeHostOwned");
		}
		case "CHAT_HOST_STOP_FAILED": return appI18n.t("inspector.resumeHostStopFailed");
		default: return apiErrorMessage(error, `Failed to resume agent (${status ?? "unknown"})`);
	}
}

/** A failed resume as a thrown Error that keeps the API error code. */
export function resumeAgentError(error: unknown, status?: number): Error {
	// The cause keeps the API error ownership mark, so the failure is not reported as a client fault.
	return Object.assign(new Error(resumeAgentErrorMessage(error, status), { cause: error }), {
		code: apiErrorCode(error),
		canStopHost: apiErrorDetails(error)?.canStopHost === true,
	});
}

/**
 * A failed resume found the old chat process still running but not accepting
 * connections. The daemon can stop that process and resume, on request.
 */
export function resumeCanStopHost(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	if ((error as { canStopHost?: unknown }).canStopHost === true) return true;
	return apiErrorCode(error) === "CHAT_RECOVERY_INCONCLUSIVE" && apiErrorDetails(error)?.canStopHost === true;
}

/** Options for a resume request. */
export interface ResumeAgentRequestOptions {
	/** Stop the old chat process first. Use only after the principal chooses it. */
	stopUnreachableHost?: boolean;
}

/** The request body for a resume, or none for a plain resume. */
export function resumeAgentRequestBody(options?: ResumeAgentRequestOptions): { stopUnreachableHost: true } | undefined {
	return options?.stopUnreachableHost ? { stopUnreachableHost: true } : undefined;
}

/** A failed resume says another app still holds the chat. */
export function resumeOpenElsewhere(error: unknown): boolean {
	return apiErrorCode(error) === "SESSION_OPEN_ELSEWHERE";
}

/**
 * Resume a local session's stopped agent, sharing one request per session.
 * Hovering a session starts it early; opening the session then joins the same
 * request instead of being refused as a second resume.
 */
export function resumeAgentOnOpen(sessionId: string, options?: ResumeAgentRequestOptions): Promise<void> {
	return resumeOnce(sessionId, async () => {
		const { error, response } = await clientForSessionHost().POST("/api/v1/sessions/{sessionId}/resume-agent", {
			params: { path: { sessionId } },
			body: resumeAgentRequestBody(options),
		});
		if (error) throw resumeAgentError(error, response.status);
	});
}

/** Run one resume per local session; later callers join the request in flight. */
export function resumeOnce(sessionId: string, run: () => Promise<void>): Promise<void> {
	const existing = resumesInFlight.get(sessionId);
	if (existing) return existing;
	const request = run().finally(() => resumesInFlight.delete(sessionId));
	resumesInFlight.set(sessionId, request);
	return request;
}

export function canResumeAgent(
	session: WorkspaceSession | undefined,
	transition?: SessionInterfaceTransition,
): boolean {
	return Boolean(
		session &&
			(session.needsResume && sessionIsActive(session) || sessionAgentExited(session)) &&
			!session.cloud &&
			!interfaceTransitionIsActive(transition),
	);
}

export function useCanResumeAgent(session: WorkspaceSession | undefined, hostId?: string): boolean {
	const baseEligible = canResumeAgent(session);
	const interfaceTransition = useSessionInterfaceTransitionStatus(baseEligible ? session?.id : undefined, hostId);
	return Boolean(
		baseEligible &&
			!interfaceTransition.isLoading &&
			!interfaceTransition.statusError &&
			!interfaceTransitionIsActive(interfaceTransition.transition),
	);
}
