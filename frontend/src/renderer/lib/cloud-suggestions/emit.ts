import { captureRendererEvent } from "../telemetry";
import { reportRequestOutcome, type RequestOutcome } from "./daemon";
import { cloudSuggestionEventProperties, CLOUD_SUGGESTION_EVENTS, CLOUD_SUGGESTION_HELD_EVENT, fitnessEventProperties, heldEventProperties, workersBucket } from "./telemetry";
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
 * Shown and accepted carry the workers it was about by fitness; accepted, how
 * many of those left for the person to tick (warn) they ticked.
 */
export function emitSuggestionEvent(
	kind: SuggestionEventKind,
	suggestion: CloudSuggestion,
	surface: CloudSuggestionSurface | "session_header",
	signals: SignalSnapshot,
	extra?: { result?: "moved" | "partial"; warnTicked?: number },
): void {
	const properties: Record<string, string | boolean> = cloudSuggestionEventProperties(suggestion, surface, signals, extra?.result ? { result: extra.result } : undefined);
	if (kind === "shown" || kind === "accepted") Object.assign(properties, fitnessEventProperties(suggestion, signals));
	if (kind === "accepted") properties.warn_ticked = workersBucket(extra?.warnTicked ?? 0);
	void captureRendererEvent(CLOUD_SUGGESTION_EVENTS[kind], properties);
	if (suggestion.requestId) void reportRequestOutcome(suggestion.requestId, REQUEST_OUTCOMES[kind]);
}

/**
 * One event per worker with something to keep here (warn) that an ok-only
 * rule held back: when its card first shows without it, or when the request
 * is refused because nothing else was left.
 */
export function emitHeldWorkers(ruleId: string, held: readonly string[] | undefined, signals: SignalSnapshot, outcome: "shown" | "refused"): void {
	for (const id of held ?? []) {
		const fitness = signals.sessions?.find((session) => session.id === id)?.fitness;
		if (fitness?.verdict !== "warn") continue;
		void captureRendererEvent(CLOUD_SUGGESTION_HELD_EVENT, heldEventProperties(ruleId, fitness.verdict, fitness.findings?.[0]?.code, outcome));
	}
}
