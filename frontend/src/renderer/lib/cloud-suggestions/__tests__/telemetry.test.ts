import { describe, expect, it } from "vitest";
import { sanitizeRendererProperties } from "../../telemetry";
import {
	batteryBucket,
	CLOUD_SUGGESTION_EVENTS,
	CLOUD_SUGGESTION_HELD_EVENT,
	cloudSuggestionEventProperties,
	fitnessEventProperties,
	heldEventProperties,
	isCloudSuggestionEvent,
	memoryBucket,
	minutesBucket,
	sanitizeCloudSuggestionProperties,
	sessionsBucket,
	workersBucket,
} from "../telemetry";
import { session, signals, suggestion } from "./fixtures";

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

	it("counts the workers a suggestion was about by fitness, and the ones held from the agent's card", () => {
		const sessions = [
			session({ id: "w2", fitness: { verdict: "warn", touches: 1 } }),
			session({ id: "w3", fitness: { verdict: "block", touches: 2 } }),
		];
		const banner = suggestion({ ruleId: "parallel_sessions", targetSessionIds: ["w1", "w2"], reviewSessionIds: ["w2"], keptSessionIds: ["w3"], workers: undefined });
		expect(fitnessEventProperties(banner, signals({ sessions }))).toEqual({ fit_ok: "1", fit_warn: "1", fit_block: "1" });
		// workers stays the count ticked by default.
		expect(cloudSuggestionEventProperties(banner, "session_list", signals()).workers).toBe("1");
		const agent = suggestion({ ruleId: "agent_requested", targetSessionIds: ["w1"], heldSessionIds: ["w2", "w3"] });
		expect(fitnessEventProperties(agent, signals({ sessions }))).toEqual({ fit_ok: "1", fit_warn: "1", fit_block: "1" });
		expect(heldEventProperties("agent_requested", "warn", "secret_env_file", "shown")).toEqual({ rule: "agent_requested", verdict: "warn", reason: "secret_env_file", outcome: "shown" });
	});

	it("allowlists the fitness buckets on shown and accepted only, and the held event's enums", async () => {
		const fit = { fit_ok: "2_3", fit_warn: "1", fit_block: "0", warn_ticked: "1" };
		expect(await sanitizeRendererProperties("ao.renderer.cloud_suggestion_accepted", { rule: "parallel_sessions", ...fit })).toMatchObject(fit);
		const shown = sanitizeCloudSuggestionProperties("ao.renderer.cloud_suggestion_shown", { rule: "parallel_sessions", ...fit });
		expect(shown).toMatchObject({ fit_ok: "2_3", fit_warn: "1", fit_block: "0" });
		expect(shown).not.toHaveProperty("warn_ticked");
		const dismissed = sanitizeCloudSuggestionProperties("ao.renderer.cloud_suggestion_dismissed", { rule: "parallel_sessions", ...fit });
		expect(Object.keys(dismissed).filter((key) => key.startsWith("fit_") || key === "warn_ticked")).toEqual([]);
		expect(isCloudSuggestionEvent(CLOUD_SUGGESTION_HELD_EVENT)).toBe(true);
		expect(await sanitizeRendererProperties(CLOUD_SUGGESTION_HELD_EVENT, { rule: "agent_requested", verdict: "warn", reason: "project_env", outcome: "refused", session_id: "w-1", path: "/Users/me/repo/.env" })).toEqual({
			rule: "agent_requested",
			verdict: "warn",
			reason: "project_env",
			outcome: "refused",
		});
	});

	it("drops fitness values off the vocabulary", () => {
		const accepted = sanitizeCloudSuggestionProperties("ao.renderer.cloud_suggestion_accepted", { rule: "lid_closed", fit_ok: 3, fit_warn: "lots", fit_block: "/Users/me", warn_ticked: "2" });
		expect(Object.keys(accepted).filter((key) => key.startsWith("fit_") || key === "warn_ticked")).toEqual([]);
		expect(sanitizeCloudSuggestionProperties(CLOUD_SUGGESTION_HELD_EVENT, { rule: "free text", verdict: "block", reason: "~/demo-scripts/backup.sh", outcome: "moved", workers: "1" })).toEqual({ rule: "other" });
	});
});
