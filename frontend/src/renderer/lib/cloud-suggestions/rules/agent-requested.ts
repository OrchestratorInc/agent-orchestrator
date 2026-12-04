import type { CloudSuggestion, CloudSuggestionRule, SessionFact } from "../types";
import { movableLocalSessions } from "../sessions";
import { sanitizeAgentReason } from "../reason";

export const AGENT_REQUESTED = "agent_requested";

/** Workers started this long before the request still count as the plan it is about. */
export const AGENT_REQUEST_LOOKBACK_MS = 15 * 60_000;

/**
 * An agent asked for the suggestion (`ao cloud suggest`): an orchestrator
 * about to start, or that just started, several workers, or a session facing a
 * long task. It still passes every gate and cap; this rule only decides what
 * it would move. For an orchestrator that is the project's workers started
 * since shortly before the request (the newest `workers` of them when the
 * agent gave a count); for any other session, the session itself. Until such
 * workers exist the request waits, so an agent may ask before or after it
 * starts them.
 */
export const agentRequestedRule: CloudSuggestionRule = {
	id: AGENT_REQUESTED,
	signals: ["agentRequests", "sessions"],
	priority: 60,
	surface: "orchestrator_chat",
	evaluate({ signals }) {
		const sessions = signals.sessions ?? [];
		const handled = new Set(signals.history?.handledRequests ?? []);
		const suggestions: CloudSuggestion[] = [];
		for (const request of signals.agentRequests ?? []) {
			if (handled.has(request.id)) continue;
			const subject = sessions.find((session) => session.id === request.sessionId);
			if (!subject) continue;
			const targets = requestTargets(subject, sessions, request.requestedAt, request.workers);
			if (targets.length === 0) continue;
			const agentText = sanitizeAgentReason(request.reason);
			suggestions.push({
				ruleId: AGENT_REQUESTED,
				surface: "orchestrator_chat",
				priority: 60,
				subjectSessionId: subject.id,
				projectId: subject.projectId,
				targetSessionIds: targets.map((session) => session.id),
				workers: targets.length,
				requestId: request.id,
				reason: agentText ? { agentText } : {},
			});
		}
		return suggestions;
	},
};

function requestTargets(subject: SessionFact, sessions: readonly SessionFact[], requestedAt: number, workers: number | undefined): SessionFact[] {
	if (subject.kind !== "orchestrator") return movableLocalSessions([subject]);
	const since = requestedAt - AGENT_REQUEST_LOOKBACK_MS;
	const recent = movableLocalSessions(sessions)
		.filter((session) => session.projectId === subject.projectId && (session.startedAt ?? 0) >= since)
		.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
	return workers && workers > 0 ? recent.slice(-workers) : recent;
}
