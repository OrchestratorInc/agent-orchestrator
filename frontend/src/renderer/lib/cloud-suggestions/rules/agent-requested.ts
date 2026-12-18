import type { AgentSuggestionRequest, CloudSuggestion, CloudSuggestionRule, SessionFact, SuggestionHistory } from "../types";
import { OPEN_SUGGESTION_TTL_MS } from "../history";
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
 * starts them. Once its card shows, it keeps to the workers it showed with:
 * a worker the agent starts later, for other work, is never moved by it.
 */
export const agentRequestedRule: CloudSuggestionRule = {
	id: AGENT_REQUESTED,
	signals: ["agentRequests", "sessions"],
	priority: 60,
	surface: "orchestrator_chat",
	evaluate({ now, signals }) {
		const sessions = signals.sessions ?? [];
		const handled = new Set(signals.history?.handledRequests ?? []);
		const shown = shownTargets(signals.history, now);
		const suggestions: CloudSuggestion[] = [];
		for (const request of withOpenRequests(signals.agentRequests ?? [], signals.history, now)) {
			if (handled.has(request.id)) continue;
			const subject = sessions.find((session) => session.id === request.sessionId);
			if (!subject) continue;
			const frozen = shown.get(request.id);
			const targets = frozen ? keptTargets(frozen, sessions) : requestTargets(subject, sessions, request.requestedAt, request.workers);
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
				requestedAt: request.requestedAt,
				...(request.workers ? { requestedWorkers: request.workers } : {}),
				reason: agentText ? { agentText } : {},
			});
		}
		return suggestions;
	},
};

/**
 * The daemon's pending requests, and those whose card is open: a request
 * leaves the pending list once the app reports it shown, but its card stays
 * until answered, with the workers it showed with.
 * A card left unanswered past OPEN_SUGGESTION_TTL_MS is not rebuilt, as the
 * engine drops other open cards then; otherwise a per-session cap above one
 * would let it pass again and keep it on screen for good.
 */
function withOpenRequests(pending: readonly AgentSuggestionRequest[], history: SuggestionHistory | undefined, now: number): AgentSuggestionRequest[] {
	const requests = [...pending];
	for (const { suggestion, openedAt } of Object.values(history?.open ?? {})) {
		if (suggestion.ruleId !== AGENT_REQUESTED || !suggestion.requestId || !suggestion.subjectSessionId || typeof suggestion.requestedAt !== "number") continue;
		if (now - openedAt > OPEN_SUGGESTION_TTL_MS) continue;
		if (requests.some((request) => request.id === suggestion.requestId)) continue;
		requests.push({
			id: suggestion.requestId,
			sessionId: suggestion.subjectSessionId,
			reason: suggestion.reason.agentText ?? "",
			requestedAt: suggestion.requestedAt,
			...(typeof suggestion.requestedWorkers === "number" && suggestion.requestedWorkers > 0 ? { workers: suggestion.requestedWorkers } : {}),
		});
	}
	return requests;
}

/** The workers each open card showed with, by request. */
function shownTargets(history: SuggestionHistory | undefined, now: number): Map<string, readonly string[]> {
	const out = new Map<string, readonly string[]>();
	for (const { suggestion, openedAt } of Object.values(history?.open ?? {})) {
		if (suggestion.ruleId === AGENT_REQUESTED && suggestion.requestId && now - openedAt <= OPEN_SUGGESTION_TTL_MS) out.set(suggestion.requestId, suggestion.targetSessionIds);
	}
	return out;
}

/** Those of a card's workers that can still move, in the card's order. */
function keptTargets(ids: readonly string[], sessions: readonly SessionFact[]): SessionFact[] {
	const movable = new Map(movableLocalSessions(sessions).map((session) => [session.id, session]));
	return ids.map((id) => movable.get(id)).filter((session): session is SessionFact => session !== undefined);
}

function requestTargets(subject: SessionFact, sessions: readonly SessionFact[], requestedAt: number, workers: number | undefined): SessionFact[] {
	if (subject.kind !== "orchestrator") return movableLocalSessions([subject]);
	const since = requestedAt - AGENT_REQUEST_LOOKBACK_MS;
	const recent = movableLocalSessions(sessions)
		.filter((session) => session.projectId === subject.projectId && (session.startedAt ?? 0) >= since)
		.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
	return workers && workers > 0 ? recent.slice(-workers) : recent;
}
