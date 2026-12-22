
import { reportRequestOutcome, type RequestOutcome } from "./daemon";
import type { CloudSuggestion, CloudSuggestionSurface, SignalSnapshot } from "./types";

export type SuggestionEventKind = "shown" | "accepted" | "dismissed" | "snoozed";

const REQUEST_OUTCOMES: Record<SuggestionEventKind, RequestOutcome> = {
	shown: "shown",
	accepted: "accepted",
	dismissed: "dismissed",
	snoozed: "snoozed",
};

/**
 * Records one suggestion event: the telemetry event (coarse buckets only) and,
 * for an agent's request, the outcome `ao cloud advise` reports back to it.
 */
export function emitSuggestionEvent(
	kind: SuggestionEventKind,
	suggestion: CloudSuggestion,
	_surface: CloudSuggestionSurface | "session_header",
	_signals: SignalSnapshot,
	_extra?: { result?: "moved" | "partial" },
): void {
	if (suggestion.requestId) void reportRequestOutcome(suggestion.requestId, REQUEST_OUTCOMES[kind]);
}
