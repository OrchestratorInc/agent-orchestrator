// Cloud suggestion events. Every property is an enum or a coarse bucket: no
// session ids, paths, repository names or agent text ever leave the app.

import { CLOUD_SUGGESTION_SURFACES, type CloudSuggestion, type CloudSuggestionSurface, type SignalSnapshot } from "./types";
import { CLOUD_SUGGESTION_RULE_IDS } from "./rules/registry";

export const CLOUD_SUGGESTION_EVENTS = {
	shown: "ao.renderer.cloud_suggestion_shown",
	accepted: "ao.renderer.cloud_suggestion_accepted",
	dismissed: "ao.renderer.cloud_suggestion_dismissed",
	snoozed: "ao.renderer.cloud_suggestion_snoozed",
} as const;

export type CloudSuggestionEvent = (typeof CLOUD_SUGGESTION_EVENTS)[keyof typeof CLOUD_SUGGESTION_EVENTS];

const EVENT_NAMES = new Set<string>(Object.values(CLOUD_SUGGESTION_EVENTS));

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
} as const;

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
	suggestion: Pick<CloudSuggestion, "ruleId" | "targetSessionIds" | "workers" | "reason">,
	surface: CloudSuggestionSurface | "session_header",
	signals: SignalSnapshot,
	extra?: { result?: (typeof BUCKETS.result)[number]; signedIn?: boolean },
): Record<string, string | boolean> {
	const onBattery = signals.power?.onBattery;
	const props: Record<string, string | boolean> = {
		rule: suggestion.ruleId,
		surface,
		workers: workersBucket(suggestion.workers ?? suggestion.targetSessionIds.length),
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

function oneOf(value: unknown, allowed: readonly string[], fallback: string): string {
	return typeof value === "string" && allowed.includes(value) ? value : fallback;
}

/** The telemetry module's allowlist for these events: anything off-vocabulary becomes "other" or is dropped. */
export function sanitizeCloudSuggestionProperties(event: string, properties?: Record<string, unknown>): Record<string, unknown> {
	const safe: Record<string, unknown> = {};
	if (!isCloudSuggestionEvent(event)) return safe;
	safe.rule = oneOf(properties?.rule, CLOUD_SUGGESTION_RULE_IDS, "other");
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
	return safe;
}
