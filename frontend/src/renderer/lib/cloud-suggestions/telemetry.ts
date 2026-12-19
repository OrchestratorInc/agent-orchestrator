// Cloud suggestion events. Every property is an enum or a coarse bucket: no
// session ids, paths, repository names or agent text ever leave the app.

import { CLOUD_SUGGESTION_SURFACES, type CloudSuggestion, type CloudSuggestionSurface, type FitnessReason, type SignalSnapshot } from "./types";
import { CLOUD_SUGGESTION_RULE_IDS } from "./rules/registry";

export const CLOUD_SUGGESTION_EVENTS = {
	shown: "ao.renderer.cloud_suggestion_shown",
	accepted: "ao.renderer.cloud_suggestion_accepted",
	dismissed: "ao.renderer.cloud_suggestion_dismissed",
	snoozed: "ao.renderer.cloud_suggestion_snoozed",
} as const;

export type CloudSuggestionEvent = (typeof CLOUD_SUGGESTION_EVENTS)[keyof typeof CLOUD_SUGGESTION_EVENTS];

/** An ok-only rule (agent_requested) left a worker with something to keep here (warn) out of its card. */
export const CLOUD_SUGGESTION_HELD_EVENT = "ao.renderer.cloud_suggestion_held";

const EVENT_NAMES = new Set<string>([...Object.values(CLOUD_SUGGESTION_EVENTS), CLOUD_SUGGESTION_HELD_EVENT]);

export function isCloudSuggestionEvent(event: string): boolean {
	return EVENT_NAMES.has(event);
}

/** Where accepting started from: the suggestion itself, or the session header's Continue in cloud. */
export const CLOUD_SUGGESTION_ACCEPT_SURFACES = [...CLOUD_SUGGESTION_SURFACES, "session_header"] as const;

const BUCKETS = {
	workers: ["0", "1", "2_3", "4_5", "6_10", "11_plus"],
	memory: ["unknown", "under_70", "70_84", "85_94", "95_plus"],
	battery: ["unknown", "under_10", "10_19", "20_49", "50_plus"],
	power: ["unknown", "battery", "ac"],
	sessions: ["0", "1_2", "3_4", "5_9", "10_plus"],
	minutes: ["unknown", "under_30", "30_59", "60_119", "120_plus"],
	result: ["moved", "partial", "failed", "cancelled", "sign_in"],
	heldVerdict: ["warn"],
	heldOutcome: ["shown", "refused"],
} as const;

/** The scanner's reason codes (sessionmove/fitness.go), the only reasons a held event names. */
export const FITNESS_REASONS: readonly FitnessReason[] = [
	"outside_run",
	"outside_write",
	"local_key_file",
	"outside_task",
	"key_env",
	"outside_read",
	"secret_env_file",
	"project_env",
	"project_symlink",
	"local_service",
	"scheduled_step",
];

const FIT_KEYS = ["fit_ok", "fit_warn", "fit_block"] as const;

export function workersBucket(count: number): string {
	if (count <= 0) return "0";
	if (count === 1) return "1";
	if (count <= 3) return "2_3";
	if (count <= 5) return "4_5";
	if (count <= 10) return "6_10";
	return "11_plus";
}

export function memoryBucket(pct: number | undefined): string {
	if (pct === undefined) return "unknown";
	if (pct < 70) return "under_70";
	if (pct < 85) return "70_84";
	if (pct < 95) return "85_94";
	return "95_plus";
}

export function batteryBucket(pct: number | undefined): string {
	if (pct === undefined) return "unknown";
	if (pct < 10) return "under_10";
	if (pct < 20) return "10_19";
	if (pct < 50) return "20_49";
	return "50_plus";
}

export function sessionsBucket(count: number | undefined): string {
	const n = count ?? 0;
	if (n <= 0) return "0";
	if (n <= 2) return "1_2";
	if (n <= 4) return "3_4";
	if (n <= 9) return "5_9";
	return "10_plus";
}

export function minutesBucket(minutes: number | undefined): string {
	if (minutes === undefined) return "unknown";
	if (minutes < 30) return "under_30";
	if (minutes < 60) return "30_59";
	if (minutes < 120) return "60_119";
	return "120_plus";
}

/** The properties for one suggestion event, already coarse. */
export function cloudSuggestionEventProperties(
	suggestion: Pick<CloudSuggestion, "ruleId" | "targetSessionIds" | "reviewSessionIds" | "workers" | "reason">,
	surface: CloudSuggestionSurface | "session_header",
	signals: SignalSnapshot,
	extra?: { result?: (typeof BUCKETS.result)[number]; signedIn?: boolean },
): Record<string, string | boolean> {
	const onBattery = signals.power?.onBattery;
	const props: Record<string, string | boolean> = {
		rule: suggestion.ruleId,
		surface,
		// Ticked by default; fit_warn counts the rest.
		workers: workersBucket((suggestion.workers ?? suggestion.targetSessionIds.length) - (suggestion.reviewSessionIds?.length ?? 0)),
		memory: memoryBucket(signals.memory?.usedPct),
		battery: batteryBucket(signals.power?.batteryPct),
		power: onBattery === undefined ? "unknown" : onBattery ? "battery" : "ac",
		sessions: sessionsBucket(signals.runningLocalSessions),
		run_minutes: minutesBucket(suggestion.reason.runMinutes),
		signed_in: signals.cloudAccount?.signedIn === true,
	};
	if (extra?.result) props.result = extra.result;
	return props;
}

function verdictOf(id: string, signals: SignalSnapshot): string | undefined {
	return signals.sessions?.find((session) => session.id === id)?.fitness?.verdict;
}

/**
 * The workers a suggestion was about, by the daemon's check, as buckets:
 * fit_ok (ticked), fit_warn (left for the person to tick, or held by an
 * ok-only rule) and fit_block (staying here).
 */
export function fitnessEventProperties(
	suggestion: Pick<CloudSuggestion, "targetSessionIds" | "reviewSessionIds" | "keptSessionIds" | "heldSessionIds">,
	signals: SignalSnapshot,
): Record<(typeof FIT_KEYS)[number], string> {
	const review = suggestion.reviewSessionIds ?? [];
	const held = suggestion.heldSessionIds ?? [];
	const heldWarn = held.filter((id) => verdictOf(id, signals) === "warn").length;
	return {
		fit_ok: workersBucket(suggestion.targetSessionIds.length - review.length),
		fit_warn: workersBucket(review.length + heldWarn),
		fit_block: workersBucket((suggestion.keptSessionIds?.length ?? 0) + held.length - heldWarn),
	};
}

/** One worker an ok-only rule held back: the rule, its verdict, the scanner's reason for it, and whether the card still showed. */
export function heldEventProperties(ruleId: string, verdict: string, reason: string | undefined, outcome: (typeof BUCKETS.heldOutcome)[number]): Record<string, string> {
	const props: Record<string, string> = { rule: ruleId, verdict, outcome };
	if (reason) props.reason = reason;
	return props;
}

function oneOf(value: unknown, allowed: readonly string[], fallback: string): string {
	return typeof value === "string" && allowed.includes(value) ? value : fallback;
}

function setIfOneOf(safe: Record<string, unknown>, key: string, value: unknown, allowed: readonly string[]): void {
	if (typeof value === "string" && allowed.includes(value)) safe[key] = value;
}

/** The telemetry module's allowlist for these events: anything off-vocabulary becomes "other" or is dropped. */
export function sanitizeCloudSuggestionProperties(event: string, properties?: Record<string, unknown>): Record<string, unknown> {
	const safe: Record<string, unknown> = {};
	if (!isCloudSuggestionEvent(event)) return safe;
	safe.rule = oneOf(properties?.rule, CLOUD_SUGGESTION_RULE_IDS, "other");
	if (event === CLOUD_SUGGESTION_HELD_EVENT) {
		setIfOneOf(safe, "verdict", properties?.verdict, BUCKETS.heldVerdict);
		setIfOneOf(safe, "reason", properties?.reason, FITNESS_REASONS);
		setIfOneOf(safe, "outcome", properties?.outcome, BUCKETS.heldOutcome);
		return safe;
	}
	safe.surface = oneOf(properties?.surface, CLOUD_SUGGESTION_ACCEPT_SURFACES, "other");
	safe.workers = oneOf(properties?.workers, BUCKETS.workers, "0");
	safe.memory = oneOf(properties?.memory, BUCKETS.memory, "unknown");
	safe.battery = oneOf(properties?.battery, BUCKETS.battery, "unknown");
	safe.power = oneOf(properties?.power, BUCKETS.power, "unknown");
	safe.sessions = oneOf(properties?.sessions, BUCKETS.sessions, "0");
	safe.run_minutes = oneOf(properties?.run_minutes, BUCKETS.minutes, "unknown");
	if (typeof properties?.signed_in === "boolean") safe.signed_in = properties.signed_in;
	if (event === CLOUD_SUGGESTION_EVENTS.accepted && typeof properties?.result === "string" && (BUCKETS.result as readonly string[]).includes(properties.result)) {
		safe.result = properties.result;
	}
	if (event === CLOUD_SUGGESTION_EVENTS.shown || event === CLOUD_SUGGESTION_EVENTS.accepted) {
		for (const key of FIT_KEYS) setIfOneOf(safe, key, properties?.[key], BUCKETS.workers);
	}
	if (event === CLOUD_SUGGESTION_EVENTS.accepted) setIfOneOf(safe, "warn_ticked", properties?.warn_ticked, BUCKETS.workers);
	return safe;
}
