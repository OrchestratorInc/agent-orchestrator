import { describe, expect, it } from "vitest";
import { sanitizeRendererProperties } from "../../telemetry";
import {
	batteryBucket,
	CLOUD_SUGGESTION_EVENTS,
	cloudSuggestionEventProperties,
	isCloudSuggestionEvent,
	memoryBucket,
	minutesBucket,
	sanitizeCloudSuggestionProperties,
	sessionsBucket,
	workersBucket,
} from "../telemetry";
import { signals, suggestion } from "./fixtures";

describe("cloud suggestion telemetry", () => {
	it("names the four events", () => {
		expect(Object.values(CLOUD_SUGGESTION_EVENTS)).toEqual([
			"ao.renderer.cloud_suggestion_shown",
			"ao.renderer.cloud_suggestion_accepted",
			"ao.renderer.cloud_suggestion_dismissed",
			"ao.renderer.cloud_suggestion_snoozed",
		]);
		expect(isCloudSuggestionEvent("ao.renderer.cloud_suggestion_shown")).toBe(true);
		expect(isCloudSuggestionEvent("ao.renderer.cloud_signed_in")).toBe(false);
	});

	it("buckets numbers coarsely", () => {
		expect([0, 1, 2, 3, 4, 5, 6, 10, 11, 40].map(workersBucket)).toEqual(["0", "1", "2_3", "2_3", "4_5", "4_5", "6_10", "6_10", "11_plus", "11_plus"]);
		expect([undefined, 69, 70, 84, 85, 94, 95, 100].map(memoryBucket)).toEqual(["unknown", "under_70", "70_84", "70_84", "85_94", "85_94", "95_plus", "95_plus"]);
		expect([undefined, 9, 10, 19, 20, 49, 50].map(batteryBucket)).toEqual(["unknown", "under_10", "10_19", "10_19", "20_49", "20_49", "50_plus"]);
		expect([undefined, 0, 2, 4, 9, 10].map(sessionsBucket)).toEqual(["0", "0", "1_2", "3_4", "5_9", "10_plus"]);
		expect([undefined, 29, 30, 59, 60, 119, 120].map(minutesBucket)).toEqual(["unknown", "under_30", "30_59", "30_59", "60_119", "60_119", "120_plus"]);
	});

	it("carries no ids, paths, names or agent text", () => {
		const props = cloudSuggestionEventProperties(
			suggestion({ ruleId: "agent_requested", requestId: "r-secret", targetSessionIds: ["w-secret"], workers: 6, reason: { agentText: "refactor /Users/me/secret-repo" } }),
			"orchestrator_chat",
			signals({ memory: { usedPct: 86 }, power: { onBattery: true, batteryPct: 18, charging: false }, runningLocalSessions: 6 }),
			{ result: "moved" },
		);
		expect(props).toEqual({ rule: "agent_requested", surface: "orchestrator_chat", workers: "6_10", memory: "85_94", battery: "10_19", power: "battery", sessions: "5_9", run_minutes: "unknown", signed_in: true, result: "moved" });
		expect(JSON.stringify(props)).not.toMatch(/secret|Users/);
	});

	it("allowlists every property through the telemetry module", async () => {
		const safe = await sanitizeRendererProperties("ao.renderer.cloud_suggestion_accepted", {
			rule: "plan_workers_strain",
			surface: "session_header",
			workers: "4_5",
			memory: "85_94",
			battery: "unknown",
			power: "ac",
			sessions: "1_2",
			run_minutes: "under_30",
			signed_in: false,
			result: "partial",
			session_id: "w-1",
			path: "/Users/me/repo",
		});
		expect(safe).toEqual({ rule: "plan_workers_strain", surface: "session_header", workers: "4_5", memory: "85_94", battery: "unknown", power: "ac", sessions: "1_2", run_minutes: "under_30", signed_in: false, result: "partial" });
	});

	it("replaces anything off-vocabulary", () => {
		expect(sanitizeCloudSuggestionProperties("ao.renderer.cloud_suggestion_shown", { rule: "free text", surface: "<x>", workers: 6, memory: "86", result: "moved" })).toEqual({
			rule: "other",
			surface: "other",
			workers: "0",
			memory: "unknown",
			battery: "unknown",
			power: "unknown",
			sessions: "0",
			run_minutes: "unknown",
		});
		expect(sanitizeCloudSuggestionProperties("ao.other", { rule: "lid_closed" })).toEqual({});
	});
});
