import { describe, expect, it } from "vitest";
import {
	emptyPerf,
	hasPerf,
	mergePerf,
	perfProperties,
	perfPropertyNames,
	recordLongTask,
	recordRequest,
	recordResume,
	recordResumeFresh,
	recordResumeStale,
	recordSessionOpen,
	recordSessionOpenDropped,
	recordStall,
	restorePerf,
} from "./uiPerformance";

describe("perfProperties", () => {
	it("buckets session opens and reports their p75", () => {
		const perf = emptyPerf();
		for (const ms of [200, 400, 800, 2000, 5000]) recordSessionOpen(perf, ms);
		expect(perfProperties(perf)).toMatchObject({
			session_open_count: 5,
			session_open_lt500_count: 2,
			session_open_lt1000_count: 1,
			session_open_lt3000_count: 1,
			session_open_ge3000_count: 1,
			session_open_p75_ms: 2000,
		});
	});

	it("splits request latency by connection kind and counts failures apart", () => {
		const perf = emptyPerf();
		recordRequest(perf, 120, "lan", true);
		recordRequest(perf, 180, "lan", true);
		recordRequest(perf, 1500, "tailscale", true);
		recordRequest(perf, 400, "tunnel", false);
		recordRequest(perf, null, "tailscale", false);
		const props = perfProperties(perf);
		expect(props).toMatchObject({
			request_count: 4,
			request_error_count: 1,
			request_unanswered_count: 1,
			request_lt300_count: 2,
			request_lt1000_count: 1,
			request_lt3000_count: 1,
			request_lan_count: 2,
			request_lan_p75_ms: 180,
			request_tailscale_count: 1,
			request_tailscale_p75_ms: 1500,
			request_tunnel_count: 1,
		});
		expect(props).not.toHaveProperty("request_relay_count");
	});

	it("counts dropped openings, and drops one slower than 30 s", () => {
		const perf = emptyPerf();
		recordSessionOpen(perf, 900);
		recordSessionOpen(perf, 31_000);
		recordSessionOpenDropped(perf);
		expect(perfProperties(perf)).toMatchObject({ session_open_count: 1, session_open_p75_ms: 900, session_open_dropped_count: 2 });
		const dropped = emptyPerf();
		recordSessionOpenDropped(dropped);
		expect(hasPerf(dropped)).toBe(true);
	});

	it("counts stalls past 100 ms, long ones past 500 ms", () => {
		const perf = emptyPerf();
		for (const ms of [40, 150, 700]) recordStall(perf, ms);
		expect(perfProperties(perf)).toMatchObject({ stall_count: 2, stall_long_count: 1, stall_total_ms: 850, stall_max_ms: 700 });
	});

	it("counts JS long tasks, those past 100 ms and 500 ms apart", () => {
		const perf = emptyPerf();
		for (const ms of [60, 120.4, 640, Number.NaN, -5, 99.6, 499.6]) recordLongTask(perf, ms);
		// 99.6 and 499.6 ms fall short of 100 and 500 ms, though they round to them.
		expect(perfProperties(perf)).toMatchObject({
			js_long_task_count: 5,
			js_long_task_ge100_count: 3,
			js_long_task_ge500_count: 1,
			js_long_task_total_ms: 1420,
			js_long_task_max_ms: 640,
		});
		const only = emptyPerf();
		recordLongTask(only, 80);
		expect(hasPerf(only)).toBe(true);
	});

	it("times returns to fresh data and counts stale ones", () => {
		const perf = emptyPerf();
		for (let i = 0; i < 3; i += 1) recordResume(perf);
		recordResumeFresh(perf, 800);
		recordResumeFresh(perf, 45_000);
		recordResumeStale(perf);
		expect(perfProperties(perf)).toMatchObject({
			resume_count: 3,
			resume_fresh_lt1000_count: 1,
			resume_fresh_ge3000_count: 1,
			resume_stale_count: 2,
		});
	});

	// The last 100 samples set the percentiles; buckets still add up to every request.
	it("keeps counting past the kept samples", () => {
		const perf = emptyPerf();
		for (let i = 0; i < 250; i += 1) recordRequest(perf, i < 150 ? 100 : 2000, "lan", true);
		const props = perfProperties(perf);
		expect(props.request_count).toBe(250);
		expect(props.request_p75_ms).toBe(2000);
		// Buckets count every request, not only the kept samples.
		expect(props).toMatchObject({ request_lt300_count: 150, request_lt3000_count: 100 });
	});

	it("leaves out what was not measured", () => {
		expect(perfProperties(emptyPerf())).toEqual({ measurement_schema_version: 2 });
		expect(hasPerf(emptyPerf())).toBe(false);
	});

	it("only produces names on the allowlist", () => {
		const perf = emptyPerf();
		for (const ms of [100, 600, 1200, 4000]) {
			recordSessionOpen(perf, ms);
			recordResumeFresh(perf, ms);
			for (const transport of ["lan", "tailscale", "tunnel", "relay", "unknown"] as const) recordRequest(perf, ms, transport, false);
		}
		recordStall(perf, 900);
		recordLongTask(perf, 700);
		recordResume(perf);
		recordSessionOpenDropped(perf);
		recordRequest(perf, null, "lan", false);
		const names = new Set(perfPropertyNames());
		expect(Object.keys(perfProperties(perf)).filter((name) => !names.has(name))).toEqual([]);
	});
});

describe("mergePerf and restorePerf", () => {
	it("adds two windows together", () => {
		const a = emptyPerf();
		const b = emptyPerf();
		recordRequest(a, 100, "lan", true);
		recordRequest(b, 300, "lan", true);
		recordStall(a, 200);
		recordStall(b, 900);
		recordLongTask(a, 120);
		recordLongTask(b, 60);
		recordSessionOpenDropped(a);
		recordRequest(b, null, "lan", false);
		const props = perfProperties(mergePerf(a, b));
		expect(props).toMatchObject({ request_count: 2, request_lan_count: 2, stall_count: 2, stall_max_ms: 900, session_open_dropped_count: 1, request_unanswered_count: 1 });
		expect(props).toMatchObject({ js_long_task_count: 2, js_long_task_ge100_count: 1, js_long_task_total_ms: 180, js_long_task_max_ms: 120 });
	});

	it("survives a save and restore, and ignores anything else", () => {
		const perf = emptyPerf();
		recordRequest(perf, 250, "tailscale", true);
		recordLongTask(perf, 300);
		expect(perfProperties(restorePerf(JSON.parse(JSON.stringify(perf))))).toEqual(perfProperties(perf));
		expect(restorePerf(undefined)).toEqual(emptyPerf());
		expect(restorePerf({ sessionOpens: "x" })).toEqual(emptyPerf());
	});

	// A window saved by the build before the long-task counts keeps what it
	// counted, but goes out as version 1: its long tasks were never counted, and
	// counting only the rest of it would pass part of the window off as all of it.
	it("restores a window saved without long-task counts as not counting them", () => {
		const perf = emptyPerf();
		recordRequest(perf, 250, "lan", true);
		recordStall(perf, 300);
		const { jsLongTasks: _omitted, ...older } = JSON.parse(JSON.stringify(perf));
		const restored = restorePerf(older);
		recordLongTask(restored, 90);
		const props = perfProperties(restored);
		expect(props).toMatchObject({ measurement_schema_version: 1, request_count: 1, stall_count: 1 });
		expect(Object.keys(props).filter((name) => name.startsWith("js_long_task"))).toEqual([]);
		const merged = mergePerf(emptyPerf(), restored);
		expect(perfProperties(merged).measurement_schema_version).toBe(1);
		expect(perfProperties(mergePerf(emptyPerf(), emptyPerf())).measurement_schema_version).toBe(2);
	});
});
