import type { CloudCpClientEvent } from "./cloud-cp";
import { scriptTimeOf as timeOf, SCRIPT_STEP_EVENT, SCRIPT_RUN_END_EVENTS, parseScriptStepPayload, groupScriptRuns } from "../../../../packages/shared/cloud/script-runs";
import type { ScriptRun, ScriptPhase } from "../../../../packages/shared/cloud/script-runs";
export { SCRIPT_STEP_EVENT, SCRIPT_RUN_END_EVENTS, cloudSessionScriptsEnded, parseScriptStepPayload, scriptStepFinished, groupScriptRuns } from "../../../../packages/shared/cloud/script-runs";
export type { ScriptPhase, ScriptStepStatus, ScriptStepEventPayload, ScriptRunStep, ScriptRunStatus, GroupScriptRunsOptions, ScriptRun } from "../../../../packages/shared/cloud/script-runs";
const CLOCK_SAMPLES = 8;
/** A lead this small is delivery time or harmless drift, not a clock to correct. */
const CLOCK_TOLERANCE_MS = 60_000;
let clockSamples: number[] = [];

/**
 * Records that an event the control plane created at `createdAt` (its clock)
 * reached the desktop just now, live. The control plane cannot have created it
 * later than its own now, so the arrival time minus `createdAt` bounds how far
 * the desktop clock runs ahead of the control plane's.
 */
export function noteControlPlaneEventArrival(createdAt: string | undefined, arrivedAt = Date.now()): void {
	const created = timeOf(createdAt);
	if (created === undefined) return;
	clockSamples = [...clockSamples, arrivedAt - created].slice(-CLOCK_SAMPLES);
}

/**
 * How far the desktop clock runs ahead of the control plane's (negative when
 * behind), from the tightest recent live arrival; 0 until one is seen or while
 * the two are within a minute of each other.
 */
export function desktopClockLeadMs(): number {
	if (clockSamples.length === 0) return 0;
	const lead = Math.min(...clockSamples);
	return Math.abs(lead) <= CLOCK_TOLERANCE_MS ? 0 : lead;
}

/** Forgets what arrivals said about the desktop clock (tests). */
export function forgetControlPlaneClock(): void {
	clockSamples = [];
}

/** The newest run of a phase, if any. */
export function latestScriptRun(runs: readonly ScriptRun[], phase: ScriptPhase): ScriptRun | undefined {
	for (let index = runs.length - 1; index >= 0; index--) {
		if (runs[index].phase === phase) return runs[index];
	}
	return undefined;
}

/** Keeps only the events {@link groupScriptRuns} reads, so a small cache can hold them. */
export function scriptStepEvents(events: readonly CloudCpClientEvent[]): CloudCpClientEvent[] {
	return events.filter((event) => event.type === SCRIPT_STEP_EVENT || SCRIPT_RUN_END_EVENTS.has(event.type));
}

/** The cache key of an event it keeps: one per (runId, step), and one end marker. */
const END_MARKER_KEY = "\u0000end";

function stepKey(event: CloudCpClientEvent): string | undefined {
	if (SCRIPT_RUN_END_EVENTS.has(event.type)) return END_MARKER_KEY;
	const payload = parseScriptStepPayload(event.payload);
	return payload ? `${payload.runId}\u0000${payload.step}` : undefined;
}

/**
 * Merges events into a sequence-ordered list that keeps only the newest event
 * per (runId, step): every event carries the step's latest output tail, so
 * older live snapshots of a step are never read again and are dropped rather
 * than held for the session's lifetime. Of the run-ending events it keeps the
 * newest, all {@link groupScriptRuns} needs. Returns `existing` unchanged when
 * nothing newer arrived.
 */
export function mergeScriptStepEvents(existing: readonly CloudCpClientEvent[], incoming: readonly CloudCpClientEvent[]): CloudCpClientEvent[] {
	const fresh = scriptStepEvents(incoming);
	if (fresh.length === 0) return existing as CloudCpClientEvent[];
	const latest = new Map<string, CloudCpClientEvent>();
	for (const event of existing) {
		const key = stepKey(event);
		const current = key ? latest.get(key) : undefined;
		if (key && (!current || event.sequence > current.sequence)) latest.set(key, event);
	}
	let changed = latest.size !== existing.length;
	for (const event of fresh) {
		const key = stepKey(event);
		if (!key) continue;
		const current = latest.get(key);
		if (current && current.sequence >= event.sequence) continue;
		latest.set(key, event);
		changed = true;
	}
	if (!changed) return existing as CloudCpClientEvent[];
	return [...latest.values()].sort((a, b) => a.sequence - b.sequence);
}

/** m:ss, or h:mm:ss past an hour, as GitHub Actions shows step times. */
export function formatScriptDuration(durationMs: number): string {
	const total = Math.max(0, Math.floor(durationMs / 1000));
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	const seconds = String(total % 60).padStart(2, "0");
	return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}
