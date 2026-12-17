// @vitest-environment node
import { describe, expect, it } from "vitest";
import { agentRequestedRule, AGENT_REQUEST_LOOKBACK_MS } from "../rules/agent-requested";
import { lidClosedRule } from "../rules/lid-closed";
import { longTaskLowBatteryRule } from "../rules/long-task-low-battery";
import { parallelSessionsRule } from "../rules/parallel-sessions";
import { planWorkersStrainRule } from "../rules/plan-workers-strain";
import { CLOUD_SUGGESTION_RULES } from "../rules/registry";
import { OPEN_SUGGESTION_TTL_MS } from "../history";
import type { CloudSuggestion, CloudSuggestionRule, SignalSnapshot } from "../types";
import { config, MIN, NOW, session, signals } from "./fixtures";

function run(rule: CloudSuggestionRule, snapshot: SignalSnapshot, overrides = {}): CloudSuggestion[] {
	const out = rule.evaluate({ now: NOW, config: config(overrides), signals: snapshot });
	return out === null ? [] : Array.isArray(out) ? out : [out];
}

const burst = (n: number, orchestratorId = "o1", projectId = "p1") => ({ orchestratorId, projectId, workerIds: Array.from({ length: n }, (_, i) => `w${i + 1}`) });

describe("rule registry", () => {
	it("registers each rule once, with the signals it reads", () => {
		const ids = CLOUD_SUGGESTION_RULES.map((rule) => rule.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids).toEqual(["agent_requested", "plan_workers_strain", "long_task_low_battery", "parallel_sessions", "lid_closed"]);
		for (const rule of CLOUD_SUGGESTION_RULES) expect(rule.signals.length).toBeGreaterThan(0);
	});
});

describe("plan_workers_strain", () => {
	it("stays quiet on a calm Mac", () => {
		expect(run(planWorkersStrainRule, signals({ workerBursts: [burst(6)] }))).toEqual([]);
	});

	it("offers the burst when memory is at the threshold", () => {
		const [out] = run(planWorkersStrainRule, signals({ workerBursts: [burst(4)], memory: { usedPct: 85 } }));
		expect(out).toMatchObject({ ruleId: "plan_workers_strain", surface: "orchestrator_chat", subjectSessionId: "o1", targetSessionIds: ["w1", "w2", "w3", "w4"], workers: 4, reason: { memoryUsedPct: 85 } });
		expect(out.reason.onBattery).toBeUndefined();
	});

	it("counts battery as strain only when onBattery is on", () => {
		const onBattery = signals({ workerBursts: [burst(5)], power: { onBattery: true } });
		expect(run(planWorkersStrainRule, onBattery)[0]?.reason).toEqual({ onBattery: true });
		expect(run(planWorkersStrainRule, onBattery, { onBattery: false })).toEqual([]);
	});

	it("reports both strains together", () => {
		const out = run(planWorkersStrainRule, signals({ workerBursts: [burst(5)], memory: { usedPct: 91 }, power: { onBattery: true } }));
		expect(out[0].reason).toEqual({ memoryUsedPct: 91, onBattery: true });
	});

	it("needs at least workersMin workers", () => {
		const strained = signals({ workerBursts: [burst(3)], memory: { usedPct: 95 } });
		expect(run(planWorkersStrainRule, strained)).toEqual([]);
		expect(run(planWorkersStrainRule, strained, { workersMin: 3 })).toHaveLength(1);
	});

	it("offers one suggestion per orchestrator", () => {
		const out = run(planWorkersStrainRule, signals({ memory: { usedPct: 95 }, workerBursts: [burst(4, "o1", "p1"), burst(2, "o2", "p2"), burst(5, "o3", "p3")] }));
		expect(out.map((s) => s.subjectSessionId)).toEqual(["o1", "o3"]);
	});
});

describe("parallel_sessions", () => {
	const workers = (n: number) => Array.from({ length: n }, (_, i) => session({ id: `w${i + 1}`, startedAt: NOW - (i + 1) * MIN }));

	it("stays quiet under parallelSessionsMin", () => {
		expect(run(parallelSessionsRule, signals({ sessions: workers(4), runningLocalSessions: 4 }))).toEqual([]);
	});

	it("offers half the running workers, longest-running first", () => {
		const [out] = run(parallelSessionsRule, signals({ sessions: workers(6), runningLocalSessions: 6 }));
		expect(out).toMatchObject({ ruleId: "parallel_sessions", surface: "session_list", reason: { runningSessions: 6 } });
		expect(out.subjectSessionId).toBeUndefined();
		expect(out.targetSessionIds).toEqual(["w6", "w5", "w4"]);
	});

	it("never offers orchestrators, remote, cloud or moving sessions", () => {
		const sessions = [
			session({ id: "o1", kind: "orchestrator" }),
			session({ id: "r1", remoteHost: true }),
			session({ id: "c1", inCloud: true }),
			session({ id: "m1", moving: true }),
			session({ id: "w1" }),
		];
		const [out] = run(parallelSessionsRule, signals({ sessions, runningLocalSessions: 5 }));
		expect(out.targetSessionIds).toEqual(["w1"]);
	});

	it("follows the server's threshold", () => {
		expect(run(parallelSessionsRule, signals({ sessions: workers(3), runningLocalSessions: 3 }), { parallelSessionsMin: 3 })).toHaveLength(1);
	});
});

describe("long_task_low_battery", () => {
	const longTask = session({ id: "w1", startedAt: NOW - 42 * MIN });

	it("offers a long task on a low battery that is not charging", () => {
		const [out] = run(longTaskLowBatteryRule, signals({ sessions: [longTask], power: { onBattery: true, batteryPct: 18, charging: false } }));
		expect(out).toMatchObject({ ruleId: "long_task_low_battery", surface: "session_banner", subjectSessionId: "w1", targetSessionIds: ["w1"], reason: { batteryPct: 18, runMinutes: 42 } });
	});

	it("stays quiet while charging, above the threshold, or without a reading", () => {
		for (const power of [{ batteryPct: 18, charging: true }, { batteryPct: 20, charging: false }, { charging: false }, {}]) {
			expect(run(longTaskLowBatteryRule, signals({ sessions: [longTask], power }))).toEqual([]);
		}
	});

	it("needs more than longSessionMinutes of run time and a known start", () => {
		const low = { batteryPct: 10, charging: false };
		expect(run(longTaskLowBatteryRule, signals({ sessions: [session({ id: "w1", startedAt: NOW - 30 * MIN })], power: low }))).toEqual([]);
		expect(run(longTaskLowBatteryRule, signals({ sessions: [session({ id: "w1", startedAt: undefined })], power: low }))).toEqual([]);
		expect(run(longTaskLowBatteryRule, signals({ sessions: [session({ id: "w1", startedAt: NOW - 31 * MIN })], power: low }))).toHaveLength(1);
	});

	it("offers each long session on its own", () => {
		const sessions = [longTask, session({ id: "w2", startedAt: NOW - 90 * MIN }), session({ id: "o1", kind: "orchestrator", startedAt: NOW - 90 * MIN })];
		const out = run(longTaskLowBatteryRule, signals({ sessions, power: { batteryPct: 5, charging: false } }));
		expect(out.map((s) => s.subjectSessionId)).toEqual(["w1", "w2"]);
	});
});

describe("lid_closed", () => {
	const sessions = [session({ id: "w1" }), session({ id: "o1", kind: "orchestrator" })];

	it("offers the running workers while the lid-closed setting is on", () => {
		const [out] = run(lidClosedRule, signals({ sessions, lidClosedKeepAwake: true }));
		expect(out).toMatchObject({ ruleId: "lid_closed", surface: "lid_setting", targetSessionIds: ["w1"] });
	});

	it("stays quiet when the setting is off, the server turned it off, or nothing runs", () => {
		expect(run(lidClosedRule, signals({ sessions, lidClosedKeepAwake: false }))).toEqual([]);
		expect(run(lidClosedRule, signals({ sessions, lidClosedKeepAwake: true }), { lidClosed: false })).toEqual([]);
		expect(run(lidClosedRule, signals({ sessions: [sessions[1]], lidClosedKeepAwake: true }))).toEqual([]);
	});
});

describe("agent_requested", () => {
	const orchestrator = session({ id: "o1", kind: "orchestrator", startedAt: NOW - 120 * MIN, turnInProgress: true });
	const request = { id: "r1", sessionId: "o1", reason: "6 parallel workers", workers: 3, requestedAt: NOW - MIN };

	it("waits until the orchestrator's workers exist", () => {
		expect(run(agentRequestedRule, signals({ sessions: [orchestrator], agentRequests: [request] }))).toEqual([]);
	});

	it("offers the newest workers the agent named, started since shortly before it asked", () => {
		const sessions = [
			orchestrator,
			session({ id: "old", startedAt: NOW - MIN - AGENT_REQUEST_LOOKBACK_MS - 1 }),
			session({ id: "w1", startedAt: NOW - 10 * MIN }),
			session({ id: "w2", startedAt: NOW - 30_000 }),
			session({ id: "w3", startedAt: NOW - 20_000 }),
			session({ id: "w4", startedAt: NOW - 10_000 }),
			session({ id: "other", projectId: "p2", startedAt: NOW - 10_000 }),
		];
		const [out] = run(agentRequestedRule, signals({ sessions, agentRequests: [request] }));
		expect(out).toMatchObject({ ruleId: "agent_requested", subjectSessionId: "o1", requestId: "r1", targetSessionIds: ["w2", "w3", "w4"], workers: 3, reason: { agentText: "6 parallel workers" } });
	});

	// The card leads with what strains this Mac (short and localized) over the
	// agent's own words; memory and power stay optional for this rule.
	it("carries what strains this Mac now, when known, next to the agent's words", () => {
		const sessions = [orchestrator, session({ id: "w1", startedAt: NOW })];
		const [strained] = run(agentRequestedRule, signals({ sessions, agentRequests: [request], memory: { usedPct: 91 }, power: { onBattery: true } } as never));
		expect(strained.reason).toEqual({ memoryUsedPct: 91, onBattery: true, agentText: "6 parallel workers" });
		const [unknown] = run(agentRequestedRule, signals({ sessions, agentRequests: [request], memory: undefined, power: undefined } as never));
		expect(unknown.reason).toEqual({ agentText: "6 parallel workers" });
	});

	it("takes every recent worker when the agent named no count", () => {
		const sessions = [orchestrator, session({ id: "w1", startedAt: NOW }), session({ id: "w2", startedAt: NOW })];
		const [out] = run(agentRequestedRule, signals({ sessions, agentRequests: [{ ...request, workers: undefined }] }));
		expect(out.targetSessionIds).toHaveLength(2);
	});

	it("moves a worker that asks for itself", () => {
		const worker = session({ id: "w9" });
		const [out] = run(agentRequestedRule, signals({ sessions: [worker], agentRequests: [{ ...request, sessionId: "w9" }] }));
		expect(out.targetSessionIds).toEqual(["w9"]);
	});

	it("skips handled requests and unknown sessions", () => {
		const sessions = [orchestrator, session({ id: "w1", startedAt: NOW })];
		const history = { shown: {}, handledRequests: ["r1"], open: {} };
		expect(run(agentRequestedRule, signals({ sessions, agentRequests: [request], history }))).toEqual([]);
		expect(run(agentRequestedRule, signals({ sessions, agentRequests: [{ ...request, sessionId: "zz" }] }))).toEqual([]);
	});

	it("keeps an open card following the workers once the request has left the daemon's pending list", () => {
		// Shown when the first worker started; the daemon then stops listing the request.
		const first = [orchestrator, session({ id: "w1", startedAt: NOW - 30_000 })];
		const [shown] = run(agentRequestedRule, signals({ sessions: first, agentRequests: [request] }));
		expect(shown).toMatchObject({ targetSessionIds: ["w1"], requestedAt: request.requestedAt, requestedWorkers: 3 });
		const history = { shown: { "session:o1": 1 }, handledRequests: [], open: { "agent_requested:o1:r1": { suggestion: shown, openedAt: NOW } } };
		const all = [...first, session({ id: "w2", startedAt: NOW - 20_000 }), session({ id: "w3", startedAt: NOW - 10_000 })];
		const [later] = run(agentRequestedRule, signals({ sessions: all, agentRequests: [], history }));
		expect(later).toMatchObject({ requestId: "r1", targetSessionIds: ["w1", "w2", "w3"], workers: 3, reason: { agentText: "6 parallel workers" } });
		// Answered: nothing comes back.
		expect(run(agentRequestedRule, signals({ sessions: all, agentRequests: [], history: { ...history, handledRequests: ["r1"] } }))).toEqual([]);
		// Left unanswered past the open card's lifetime: it is not rebuilt, so a
		// cap above one cannot keep it on screen for good.
		const expired = { ...history, open: { "agent_requested:o1:r1": { suggestion: shown, openedAt: NOW - OPEN_SUGGESTION_TTL_MS - 1 } } };
		expect(run(agentRequestedRule, signals({ sessions: all, agentRequests: [], history: expired }), { maxPerSession: 5 })).toEqual([]);
	});

	it("sanitises the agent's words before they can show", () => {
		const sessions = [orchestrator, session({ id: "w1", startedAt: NOW })];
		const [out] = run(agentRequestedRule, signals({ sessions, agentRequests: [{ ...request, reason: "<b>Busy</b> see https://x.example" }] }));
		expect(out.reason.agentText).toBe("b Busy /b see");
		const [none] = run(agentRequestedRule, signals({ sessions, agentRequests: [{ ...request, reason: "https://only.example" }] }));
		expect(none.reason).toEqual({});
	});
});
