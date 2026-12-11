import { captureRendererEvent } from "../telemetry";
import { reportRequestOutcome, type RequestOutcome } from "./daemon";
import { cloudSuggestionEventProperties, CLOUD_SUGGESTION_EVENTS } from "./telemetry";
import type { CloudSuggestion, CloudSuggestionSurface, SignalSnapshot } from "./types";

export type SuggestionEventKind = keyof typeof CLOUD_SUGGESTION_EVENTS;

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
	surface: CloudSuggestionSurface | "session_header",
	signals: SignalSnapshot,
	extra?: { result?: "moved" | "partial" },
): void {
	void captureRendererEvent(CLOUD_SUGGESTION_EVENTS[kind], cloudSuggestionEventProperties(suggestion, surface, signals, extra));
	if (suggestion.requestId) void reportRequestOutcome(suggestion.requestId, REQUEST_OUTCOMES[kind]);
}
