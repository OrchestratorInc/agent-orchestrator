// @vitest-environment node
import { describe, expect, it } from "vitest";
import { evaluateSuggestions, OPEN_SUGGESTION_TTL_MS, runRule } from "../engine";
import { instanceKey } from "../gates";
import type { CloudSuggestionRule } from "../types";
import { config, MIN, NOW, session, signals, suggestion } from "./fixtures";

const workers = Array.from({ length: 6 }, (_, i) => session({ id: `w${i + 1}`, startedAt: NOW - (i + 1) * MIN }));
const orchestrator = session({ id: "o1", kind: "orchestrator", startedAt: NOW - 60 * MIN });
const strained = signals({
	sessions: [orchestrator, ...workers],
	runningLocalSessions: 6,
	memory: { usedPct: 90 },
	workerBursts: [{ orchestratorId: "o1", projectId: "p1", workerIds: workers.map((w) => w.id) }],
});

describe("evaluateSuggestions", () => {
	it("shows the orchestrator's card and lets it claim its workers from the session-list banner", () => {
		const { visible, decisions } = evaluateSuggestions({ now: NOW, signals: strained });
		expect(visible.map((s) => s.ruleId)).toEqual(["plan_workers_strain"]);
		expect(decisions).toContainEqual({ ruleId: "parallel_sessions", blockedBy: "outranked" });
	});

	it("shows the session-list banner when no card claims the sessions", () => {
		const { visible } = evaluateSuggestions({ now: NOW, signals: { ...strained, memory: { usedPct: 40 } } });
		expect(visible.map((s) => s.ruleId)).toEqual(["parallel_sessions"]);
	});

	it("keeps the lid-closed row alongside other suggestions", () => {
		const { visible } = evaluateSuggestions({ now: NOW, signals: { ...strained, lidClosedKeepAwake: true } });
		expect(visible.map((s) => s.ruleId).sort()).toEqual(["lid_closed", "plan_workers_strain"]);
	});

	it("skips a rule whose signals are missing", () => {
		const { visible, decisions } = evaluateSuggestions({ now: NOW, signals: { ...strained, memory: undefined } });
		expect(decisions).toContainEqual({ ruleId: "plan_workers_strain", blockedBy: "missing_signals" });
		expect(visible.map((s) => s.ruleId)).toEqual(["parallel_sessions"]);
	});

	it("survives a rule that throws", () => {
		const broken: CloudSuggestionRule = { id: "broken", signals: ["sessions"], priority: 99, surface: "session_list", evaluate: () => { throw new Error("bug"); } };
		expect(runRule(broken, NOW, config(), strained)).toEqual({ ruleId: "broken", blockedBy: "rule_failed" });
		const { decisions } = evaluateSuggestions({ now: NOW, signals: strained, rules: [broken] });
		expect(decisions).toEqual([{ ruleId: "broken", blockedBy: "rule_failed" }]);
	});

	it("reports the gate that refused each candidate", () => {
		const { visible, decisions } = evaluateSuggestions({ now: NOW, signals: { ...strained, userEnabled: false } });
		expect(visible).toEqual([]);
		expect(decisions).toContainEqual({ ruleId: "plan_workers_strain", subjectSessionId: "o1", blockedBy: "user_switch_off" });
	});

	it("keeps a card on screen after what triggered it eases", () => {
		const shown = suggestion({ targetSessionIds: ["w1", "w2"], workers: 2 });
		const history = { shown: { "session:o1": 1 }, handledRequests: [], open: { [instanceKey(shown)]: { suggestion: shown, openedAt: NOW - MIN } } };
		const calm = { ...strained, memory: { usedPct: 30 }, history };
		const { visible } = evaluateSuggestions({ now: NOW, signals: calm });
		expect(visible.find((s) => s.ruleId === "plan_workers_strain")).toMatchObject({ targetSessionIds: ["w1", "w2"] });
		// The banner may still offer the other running workers, never the card's own.
		const banner = visible.find((s) => s.ruleId === "parallel_sessions");
		expect(banner?.targetSessionIds.some((id) => id === "w1" || id === "w2")).toBe(false);
	});

	it("drops an open card past its TTL, or once its sessions moved", () => {
		const shown = suggestion({ targetSessionIds: ["w1"], workers: 1 });
		const stale = { shown: { "session:o1": 1 }, handledRequests: [], open: { [instanceKey(shown)]: { suggestion: shown, openedAt: NOW - OPEN_SUGGESTION_TTL_MS - 1 } } };
		expect(evaluateSuggestions({ now: NOW, signals: { ...strained, memory: { usedPct: 30 }, history: stale } }).visible.map((s) => s.ruleId)).toEqual(["parallel_sessions"]);
		const open = { ...stale, open: { [instanceKey(shown)]: { suggestion: shown, openedAt: NOW } } };
		const moved = [orchestrator, session({ id: "w1", inCloud: true })];
		expect(evaluateSuggestions({ now: NOW, signals: { ...strained, sessions: moved, memory: { usedPct: 30 }, history: open } }).visible).toEqual([]);
	});

	it("drops stopped workers from an open card, and the card once none of them runs", () => {
		// Accepting moves only running sessions (canMoveToCloud), so a card that
		// kept a stopped worker would count it in its title, and one whose workers
		// all stopped would offer Run in cloud that opens nothing.
		const shown = suggestion({ targetSessionIds: ["w1", "w2"], workers: 2 });
		const history = { shown: { "session:o1": 1 }, handledRequests: [], open: { [instanceKey(shown)]: { suggestion: shown, openedAt: NOW - MIN } } };
		const oneStopped = [orchestrator, session({ id: "w1", running: false }), session({ id: "w2" })];
		const calm = { ...strained, sessions: oneStopped, runningLocalSessions: 1, workerBursts: [], memory: { usedPct: 30 }, history };
		expect(evaluateSuggestions({ now: NOW, signals: calm }).visible.find((s) => s.ruleId === "plan_workers_strain")).toMatchObject({ targetSessionIds: ["w2"], workers: 1 });
		const allStopped = [orchestrator, session({ id: "w1", running: false }), session({ id: "w2", running: false })];
		const { visible, decisions } = evaluateSuggestions({ now: NOW, signals: { ...calm, sessions: allStopped, runningLocalSessions: 0 } });
		expect(visible).toEqual([]);
		expect(decisions).toContainEqual(expect.objectContaining({ ruleId: "plan_workers_strain", blockedBy: "no_sessions", open: true }));
	});

	it("marks a refusal of an open card, or of sessions moving now, so it is not final", () => {
		const shown = suggestion({ targetSessionIds: ["w1"], workers: 1 });
		const open = { shown: { "session:o1": 1 }, handledRequests: [], open: { [instanceKey(shown)]: { suggestion: shown, openedAt: NOW } } };
		const moving = [orchestrator, session({ id: "w1", moving: true })];
		const { decisions } = evaluateSuggestions({ now: NOW, signals: { ...strained, sessions: moving, memory: { usedPct: 30 }, history: open } });
		expect(decisions.find((d) => d.ruleId === "plan_workers_strain")).toMatchObject({ blockedBy: "in_cloud", open: true, moving: true });
	});

	it("never repeats a card beyond the per-session cap", () => {
		const history = { shown: { "session:o1": 1 }, handledRequests: [], open: {} };
		const { decisions } = evaluateSuggestions({ now: NOW, signals: { ...strained, history } });
		expect(decisions).toContainEqual({ ruleId: "plan_workers_strain", subjectSessionId: "o1", blockedBy: "session_cap" });
	});

	it("waits for the orchestrator's turn to end", () => {
		const busy = { ...strained, sessions: [{ ...orchestrator, turnInProgress: true }, ...workers] };
		const { decisions } = evaluateSuggestions({ now: NOW, signals: busy });
		expect(decisions).toContainEqual({ ruleId: "plan_workers_strain", subjectSessionId: "o1", blockedBy: "mid_turn" });
	});

	it("prefers the agent's own request over the rule for the same orchestrator", () => {
		const withRequest = { ...strained, agentRequests: [{ id: "r1", sessionId: "o1", reason: "6 workers", workers: 6, requestedAt: NOW }] };
		const { visible, decisions } = evaluateSuggestions({ now: NOW, signals: withRequest });
		expect(visible.map((s) => s.ruleId)).toEqual(["agent_requested"]);
		expect(decisions).toContainEqual({ ruleId: "plan_workers_strain", subjectSessionId: "o1", blockedBy: "outranked" });
	});

	it("uses the defaults when no config signal arrived", () => {
		expect(evaluateSuggestions({ now: NOW, signals: { ...strained, config: undefined } }).config.workersMin).toBe(4);
	});
});
