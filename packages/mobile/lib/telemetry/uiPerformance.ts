// How fast the app responded, counted on the phone and sent once per usage
// window as `mobile.usage.ui_performance`: the mobile counterpart of the
// desktop's ao.usage.ui_performance (docs/telemetry.md, "UI responsiveness").
// Pure: the usage tracker (uiUsage.ts) owns the window and calls these.
//
// Only counts, durations in milliseconds and fixed connection kinds leave the
// phone. No route, session, host or address is recorded.

export const PERF_EVENT = "mobile.usage.ui_performance";
// 2 added the js_long_task_* counts: before it, their absence says nothing. A
// window the long-task counts did not cover throughout is still sent as 1.
export const PERF_MEASUREMENT_SCHEMA_VERSION = 2;
const PERF_SCHEMA_WITHOUT_LONG_TASKS = 1;

/** How the phone reached the machine that answered (lib/endpoints.ts). */
export const TRANSPORTS = ["lan", "tailscale", "tunnel", "relay", "unknown"] as const;
export type Transport = (typeof TRANSPORTS)[number];

/**
 * A stall: the probe's timer ran this much later than asked. On iOS timers run
 * on the JS thread, so only a busy JS thread delays them; on Android they are
 * driven from the UI thread's frame callback, so a long UI frame delays them
 * too. The js_long_task_* counts are the JS thread alone, on both.
 */
export const STALL_MS = 100;
export const LONG_STALL_MS = 500;
/** Back in front without fresh data this long counts as a stale return. */
export const RESUME_STALE_MS = 30_000;
/** A session taking longer than this to show its content is dropped, not timed, as the desktop's switches are. */
export const SESSION_OPEN_MAX_MS = 30_000;
// The last this many samples of each duration, enough for a p75 or p95.
const SAMPLES = 100;

export const SESSION_OPEN_EDGES = [500, 1000, 3000] as const;
export const REQUEST_EDGES = [300, 1000, 3000] as const;
export const RESUME_EDGES = [1000, 3000] as const;

// `next` counts every value; `values` keeps the last SAMPLES for percentiles;
// `buckets` counts every value by edge, exactly, when the metric is bucketed.
type Samples = { values: number[]; next: number; buckets?: number[] };

export type PerfWindow = {
	sessionOpens: Samples;
	/** Openings not timed: left, switched away from or backgrounded before the content showed, or too slow. */
	sessionOpensDropped: number;
	stalls: { count: number; long: number; totalMs: number; maxMs: number };
	/**
	 * JS tasks of 50 ms or more, as React Native's long-task observer reports
	 * them; null for a window started by a build that did not count them, which
	 * stays uncounted rather than reporting part of the window as all of it.
	 */
	jsLongTasks: LongTasks | null;
	/**
	 * Answered requests are the samples; `errors` counts those answered with an
	 * error status, and `unanswered` the requests that got no answer at all.
	 */
	requests: Samples & { errors: number; unanswered: number; byTransport: Partial<Record<Transport, Samples>> };
	resumes: { count: number; stale: number; fresh: Samples };
};

function emptySamples(edges?: readonly number[]): Samples {
	return edges ? { values: [], next: 0, buckets: new Array(edges.length + 1).fill(0) } : { values: [], next: 0 };
}

type LongTasks = { count: number; over100: number; over500: number; totalMs: number; maxMs: number };

function emptyLongTasks(): LongTasks {
	return { count: 0, over100: 0, over500: 0, totalMs: 0, maxMs: 0 };
}

export function emptyPerf(): PerfWindow {
	return {
		sessionOpens: emptySamples(SESSION_OPEN_EDGES),
		sessionOpensDropped: 0,
		stalls: { count: 0, long: 0, totalMs: 0, maxMs: 0 },
		jsLongTasks: emptyLongTasks(),
		requests: { ...emptySamples(REQUEST_EDGES), errors: 0, unanswered: 0, byTransport: {} },
		resumes: { count: 0, stale: 0, fresh: emptySamples(RESUME_EDGES) },
	};
}

function bucketOf(ms: number, edges: readonly number[]): number {
	const index = edges.findIndex((edge) => ms < edge);
	return index < 0 ? edges.length : index;
}

// Counts every value but keeps only the last SAMPLES of them.
function add(samples: Samples, value: number, edges?: readonly number[]): void {
	const ms = Math.max(0, Math.round(value));
	if (samples.values.length < SAMPLES) samples.values.push(ms);
	else samples.values[samples.next % SAMPLES] = ms;
	samples.next += 1;
	if (edges && samples.buckets) samples.buckets[bucketOf(ms, edges)] += 1;
}

function count(samples: Samples): number {
	return samples.next;
}

function percentile(samples: Samples, p: number): number | undefined {
	if (!samples.values.length) return undefined;
	const sorted = [...samples.values].sort((a, b) => a - b);
	return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

function bucketCounts(samples: Samples, prefix: string, edges: readonly number[]): Record<string, number> {
	const out: Record<string, number> = {};
	const buckets = samples.buckets ?? [];
	edges.forEach((edge, index) => {
		if (buckets[index]) out[`${prefix}_lt${edge}_count`] = buckets[index];
	});
	const rest = buckets[edges.length];
	if (rest) out[`${prefix}_ge${edges[edges.length - 1]}_count`] = rest;
	return out;
}

/** A session showed its content `ms` after its screen came up; past SESSION_OPEN_MAX_MS it is dropped. */
export function recordSessionOpen(perf: PerfWindow, ms: number): void {
	if (ms > SESSION_OPEN_MAX_MS) perf.sessionOpensDropped += 1;
	else add(perf.sessionOpens, ms, SESSION_OPEN_EDGES);
}

/** An opening that was not timed because its content never showed while it was in front. */
export function recordSessionOpenDropped(perf: PerfWindow): void {
	perf.sessionOpensDropped += 1;
}

export function recordStall(perf: PerfWindow, lateMs: number): void {
	if (lateMs < STALL_MS) return;
	perf.stalls.count += 1;
	if (lateMs >= LONG_STALL_MS) perf.stalls.long += 1;
	perf.stalls.totalMs += Math.round(lateMs);
	perf.stalls.maxMs = Math.max(perf.stalls.maxMs, Math.round(lateMs));
}

/**
 * A JS task the long-task observer reported; it reports only tasks of 50 ms or
 * more. `over100` uses the stall threshold, so the two can be compared.
 */
export function recordLongTask(perf: PerfWindow, durationMs: number): void {
	const tasks = perf.jsLongTasks;
	if (!tasks || !Number.isFinite(durationMs) || durationMs <= 0) return;
	const ms = Math.round(durationMs);
	tasks.count += 1;
	// The unrounded duration, so a 99.6 ms task is not counted as 100 ms or more.
	if (durationMs >= STALL_MS) tasks.over100 += 1;
	if (durationMs >= LONG_STALL_MS) tasks.over500 += 1;
	tasks.totalMs += ms;
	tasks.maxMs = Math.max(tasks.maxMs, ms);
}

/** A daemon request: its time to an answer, or `null` when none came (timeout, offline). */
export function recordRequest(perf: PerfWindow, ms: number | null, transport: Transport, ok: boolean): void {
	if (ms === null) {
		perf.requests.unanswered += 1;
		return;
	}
	if (!ok) perf.requests.errors += 1;
	add(perf.requests, ms, REQUEST_EDGES);
	const byTransport = perf.requests.byTransport[transport] ?? emptySamples();
	add(byTransport, ms);
	perf.requests.byTransport[transport] = byTransport;
}

/** The app came back to the front with a machine paired. */
export function recordResume(perf: PerfWindow): void {
	perf.resumes.count += 1;
}

/** Fresh data arrived `ms` after a return to the front; past RESUME_STALE_MS it was a stale return. */
export function recordResumeFresh(perf: PerfWindow, ms: number): void {
	if (ms >= RESUME_STALE_MS) perf.resumes.stale += 1;
	add(perf.resumes.fresh, ms, RESUME_EDGES);
}

/** A return to the front that went back to the background before any fresh data. */
export function recordResumeStale(perf: PerfWindow): void {
	perf.resumes.stale += 1;
}

export function hasPerf(perf: PerfWindow): boolean {
	return count(perf.sessionOpens) > 0 || perf.sessionOpensDropped > 0 || perf.stalls.count > 0 || (perf.jsLongTasks?.count ?? 0) > 0 || count(perf.requests) > 0
		|| perf.requests.unanswered > 0 || perf.resumes.count > 0;
}

function mergeSamples(a: Samples, b: Samples): Samples {
	const out: Samples = { values: [...a.values], next: a.next };
	for (const value of b.values) add(out, value);
	// Values dropped from b before it was merged still count.
	out.next = a.next + b.next;
	if (a.buckets || b.buckets) {
		const length = Math.max(a.buckets?.length ?? 0, b.buckets?.length ?? 0);
		out.buckets = Array.from({ length }, (_, i) => (a.buckets?.[i] ?? 0) + (b.buckets?.[i] ?? 0));
	}
	return out;
}

// Counted for the merged window only if both parts were counted.
function mergeLongTasks(a: LongTasks | null, b: LongTasks | null): LongTasks | null {
	if (!a || !b) return null;
	return {
		count: a.count + b.count,
		over100: a.over100 + b.over100,
		over500: a.over500 + b.over500,
		totalMs: a.totalMs + b.totalMs,
		maxMs: Math.max(a.maxMs, b.maxMs),
	};
}

export function mergePerf(a: PerfWindow, b: PerfWindow): PerfWindow {
	const byTransport: Partial<Record<Transport, Samples>> = { ...a.requests.byTransport };
	for (const transport of TRANSPORTS) {
		const other = b.requests.byTransport[transport];
		if (other) byTransport[transport] = mergeSamples(byTransport[transport] ?? emptySamples(), other);
	}
	return {
		sessionOpens: mergeSamples(a.sessionOpens, b.sessionOpens),
		sessionOpensDropped: a.sessionOpensDropped + b.sessionOpensDropped,
		stalls: {
			count: a.stalls.count + b.stalls.count,
			long: a.stalls.long + b.stalls.long,
			totalMs: a.stalls.totalMs + b.stalls.totalMs,
			maxMs: Math.max(a.stalls.maxMs, b.stalls.maxMs),
		},
		jsLongTasks: mergeLongTasks(a.jsLongTasks, b.jsLongTasks),
		requests: {
			...mergeSamples(a.requests, b.requests),
			errors: a.requests.errors + b.requests.errors,
			unanswered: a.requests.unanswered + b.requests.unanswered,
			byTransport,
		},
		resumes: { count: a.resumes.count + b.resumes.count, stale: a.resumes.stale + b.resumes.stale, fresh: mergeSamples(a.resumes.fresh, b.resumes.fresh) },
	};
}

function isSamples(value: unknown, edges?: readonly number[]): value is Samples {
	const s = value as Samples | null;
	return !!s && Array.isArray(s.values) && s.values.every((v) => Number.isFinite(v)) && Number.isFinite(s.next)
		&& (!edges || (Array.isArray(s.buckets) && s.buckets.length === edges.length + 1 && s.buckets.every((v) => Number.isFinite(v))));
}

function restoreLongTasks(value: unknown): LongTasks | null {
	const t = value as LongTasks | null;
	return t && typeof t === "object" && [t.count, t.over100, t.over500, t.totalMs, t.maxMs].every(Number.isFinite) ? t : null;
}

/**
 * A saved window's perf part, trusted only in the shape this file writes; empty
 * otherwise. A window saved before the long-task counts existed keeps the rest,
 * and is marked as not counting long tasks.
 */
export function restorePerf(value: unknown): PerfWindow {
	const p = value as PerfWindow | null;
	if (!p || typeof p !== "object" || !isSamples(p.sessionOpens, SESSION_OPEN_EDGES) || !isSamples(p.requests, REQUEST_EDGES) || !isSamples(p.resumes?.fresh, RESUME_EDGES)
		|| !p.stalls || ![p.sessionOpensDropped, p.stalls.count, p.stalls.long, p.stalls.totalMs, p.stalls.maxMs, p.requests.errors, p.requests.unanswered, p.resumes.count, p.resumes.stale].every(Number.isFinite)
		|| typeof p.requests.byTransport !== "object" || p.requests.byTransport === null) {
		return emptyPerf();
	}
	const byTransport: Partial<Record<Transport, Samples>> = {};
	for (const transport of TRANSPORTS) {
		const samples = p.requests.byTransport[transport];
		if (isSamples(samples)) byTransport[transport] = samples;
	}
	return { ...p, jsLongTasks: restoreLongTasks(p.jsLongTasks), requests: { ...p.requests, byTransport } };
}

/** The event's own properties. Zeros and unmeasured percentiles are left out. */
export function perfProperties(perf: PerfWindow): Record<string, number> {
	const longTasks = perf.jsLongTasks;
	const props: Record<string, number> = { measurement_schema_version: longTasks ? PERF_MEASUREMENT_SCHEMA_VERSION : PERF_SCHEMA_WITHOUT_LONG_TASKS };
	const set = (key: string, value: number | undefined) => {
		if (value !== undefined && value > 0) props[key] = value;
	};
	set("session_open_count", count(perf.sessionOpens));
	Object.assign(props, bucketCounts(perf.sessionOpens, "session_open", SESSION_OPEN_EDGES));
	set("session_open_p75_ms", percentile(perf.sessionOpens, 75));
	set("session_open_dropped_count", perf.sessionOpensDropped);
	set("stall_count", perf.stalls.count);
	set("stall_long_count", perf.stalls.long);
	set("stall_total_ms", perf.stalls.totalMs);
	set("stall_max_ms", perf.stalls.maxMs);
	if (longTasks) {
		set("js_long_task_count", longTasks.count);
		set("js_long_task_ge100_count", longTasks.over100);
		set("js_long_task_ge500_count", longTasks.over500);
		set("js_long_task_total_ms", longTasks.totalMs);
		set("js_long_task_max_ms", longTasks.maxMs);
	}
	set("request_count", count(perf.requests));
	set("request_error_count", perf.requests.errors);
	set("request_unanswered_count", perf.requests.unanswered);
	Object.assign(props, bucketCounts(perf.requests, "request", REQUEST_EDGES));
	set("request_p75_ms", percentile(perf.requests, 75));
	set("request_p95_ms", percentile(perf.requests, 95));
	for (const transport of TRANSPORTS) {
		const samples = perf.requests.byTransport[transport];
		if (!samples) continue;
		set(`request_${transport}_count`, count(samples));
		set(`request_${transport}_p75_ms`, percentile(samples, 75));
	}
	set("resume_count", perf.resumes.count);
	set("resume_stale_count", perf.resumes.stale);
	Object.assign(props, bucketCounts(perf.resumes.fresh, "resume_fresh", RESUME_EDGES));
	set("resume_fresh_p75_ms", percentile(perf.resumes.fresh, 75));
	return props;
}

/** Every property name perfProperties can produce, for the allowlist. */
export function perfPropertyNames(): string[] {
	const names = [
		"measurement_schema_version",
		"session_open_count", "session_open_p75_ms", "session_open_dropped_count",
		"stall_count", "stall_long_count", "stall_total_ms", "stall_max_ms",
		"js_long_task_count", "js_long_task_ge100_count", "js_long_task_ge500_count", "js_long_task_total_ms", "js_long_task_max_ms",
		"request_count", "request_error_count", "request_unanswered_count", "request_p75_ms", "request_p95_ms",
		"resume_count", "resume_stale_count", "resume_fresh_p75_ms",
	];
	const buckets = (prefix: string, edges: readonly number[]) => [
		...edges.map((edge) => `${prefix}_lt${edge}_count`),
		`${prefix}_ge${edges[edges.length - 1]}_count`,
	];
	names.push(...buckets("session_open", SESSION_OPEN_EDGES), ...buckets("request", REQUEST_EDGES), ...buckets("resume_fresh", RESUME_EDGES));
	for (const transport of TRANSPORTS) names.push(`request_${transport}_count`, `request_${transport}_p75_ms`);
	return names;
}
