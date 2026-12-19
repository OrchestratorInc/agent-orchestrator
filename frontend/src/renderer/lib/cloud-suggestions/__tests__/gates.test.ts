// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
	applyGates,
	capKey,
	cloudOfferingGate,
	GATES,
	githubRemoteGate,
	hasSessionsGate,
	inCloudGate,
	instanceKey,
	localDependencyGate,
	midTurnGate,
	needsSignIn,
	preselectedTargets,
	remoteHostGate,
	sessionCapGate,
	snoozeGate,
	suggestionSessionIds,
	userSwitchGate,
	type GateContext,
} from "../gates";
import type { SignalSnapshot } from "../types";
import { config, NOW, session, signals, suggestion } from "./fixtures";

function ctx(snapshot: SignalSnapshot, overrides: Partial<GateContext> = {}): GateContext {
	return { now: NOW, config: snapshot.config ?? config(), signals: snapshot, openKeys: new Set(), appShown: {}, ...overrides };
}

const sessions = [session({ id: "o1", kind: "orchestrator" }), session({ id: "w1" }), session({ id: "w2" })];

describe("gates", () => {
	it("user switch: off blocks, on or unknown passes", () => {
		expect(userSwitchGate.check(suggestion(), ctx(signals({ userEnabled: false })))).toEqual({ pass: false, gate: "user_switch_off" });
		expect(userSwitchGate.check(suggestion(), ctx(signals({ userEnabled: true })))).toEqual({ pass: true });
		expect(userSwitchGate.check(suggestion(), ctx(signals({ userEnabled: undefined })))).toEqual({ pass: true });
	});

	it("cloud offering: needs cloud on and the server switch, and an offering with somewhere to run once signed in", () => {
		const blocked = { pass: false, gate: "cloud_unavailable" };
		expect(cloudOfferingGate.check(suggestion(), ctx(signals({ config: config({ enabled: false }) })))).toEqual(blocked);
		expect(cloudOfferingGate.check(suggestion(), ctx(signals({ cloudAccount: { cloudEnabled: false, signedIn: true } })))).toEqual(blocked);
		expect(cloudOfferingGate.check(suggestion(), ctx(signals({ cloudAccount: undefined })))).toEqual(blocked);
		expect(cloudOfferingGate.check(suggestion(), ctx(signals({ cloudAccount: { cloudEnabled: true, signedIn: true, offeringAvailable: false } })))).toEqual(blocked);
		// Signed out the offering is unknown: show, and sign in on accept.
		expect(cloudOfferingGate.check(suggestion(), ctx(signals({ cloudAccount: { cloudEnabled: true, signedIn: false } })))).toEqual({ pass: true });
		expect(cloudOfferingGate.check(suggestion(), ctx(signals({ cloudAccount: { cloudEnabled: true, signedIn: true } })))).toEqual({ pass: true });
	});

	it("snooze: quiet until it ends", () => {
		const history = (snoozedUntil: number) => ({ shown: {}, handledRequests: [], open: {}, snoozedUntil });
		expect(snoozeGate.check(suggestion(), ctx(signals({ history: history(NOW + 1) })))).toEqual({ pass: false, gate: "snoozed" });
		expect(snoozeGate.check(suggestion(), ctx(signals({ history: history(NOW) })))).toEqual({ pass: true });
	});

	it("session cap: counts per subject session, and per app run for suggestions about the Mac", () => {
		const shown = { shown: { "session:o1": 1 }, handledRequests: [], open: {} };
		expect(sessionCapGate.check(suggestion(), ctx(signals({ history: shown })))).toEqual({ pass: false, gate: "session_cap" });
		expect(sessionCapGate.check(suggestion({ subjectSessionId: "o2" }), ctx(signals({ history: shown })))).toEqual({ pass: true });
		expect(sessionCapGate.check(suggestion(), ctx(signals({ history: shown, config: config({ maxPerSession: 2 }) })))).toEqual({ pass: true });
		const global = suggestion({ ruleId: "parallel_sessions", subjectSessionId: undefined });
		expect(sessionCapGate.check(global, ctx(signals(), { appShown: { "app:parallel_sessions": 1 } }))).toEqual({ pass: false, gate: "session_cap" });
		expect(sessionCapGate.check(suggestion(), ctx(signals({ config: config({ maxPerSession: 0 }) })))).toEqual({ pass: false, gate: "session_cap" });
	});

	it("session cap: a suggestion already on screen keeps its place", () => {
		const shown = { shown: { "session:o1": 1 }, handledRequests: [], open: {} };
		const s = suggestion();
		expect(sessionCapGate.check(s, ctx(signals({ history: shown }), { openKeys: new Set([instanceKey(s)]) }))).toEqual({ pass: true });
	});

	it("mid-turn: never while the subject session is in a turn", () => {
		const busy = signals({ sessions: [session({ id: "o1", kind: "orchestrator", turnInProgress: true })] });
		expect(midTurnGate.check(suggestion(), ctx(busy))).toEqual({ pass: false, gate: "mid_turn" });
		expect(midTurnGate.check(suggestion(), ctx(signals({ sessions })))).toEqual({ pass: true });
		expect(midTurnGate.check(suggestion({ subjectSessionId: undefined }), ctx(busy))).toEqual({ pass: true });
	});

	it("remote host: never in a remote host's view or for its sessions", () => {
		expect(remoteHostGate.check(suggestion(), ctx(signals({ sessions, remoteHost: true })))).toEqual({ pass: false, gate: "remote_host" });
		const remote = [session({ id: "o1", kind: "orchestrator", remoteHost: true }), session({ id: "w1" })];
		expect(remoteHostGate.check(suggestion(), ctx(signals({ sessions: remote })))).toEqual({ pass: false, gate: "remote_host" });
		const mixed = [session({ id: "o1", kind: "orchestrator" }), session({ id: "w1", remoteHost: true }), session({ id: "w2" })];
		expect(remoteHostGate.check(suggestion(), ctx(signals({ sessions: mixed })))).toEqual({ pass: true, targets: ["w2"] });
	});

	it("in cloud: drops sessions already in cloud or moving, and blocks when none are left", () => {
		const some = [session({ id: "o1", kind: "orchestrator" }), session({ id: "w1", inCloud: true }), session({ id: "w2" })];
		expect(inCloudGate.check(suggestion(), ctx(signals({ sessions: some })))).toEqual({ pass: true, targets: ["w2"] });
		const none = [session({ id: "o1", kind: "orchestrator" }), session({ id: "w1", moving: true }), session({ id: "w2", inCloud: true })];
		expect(inCloudGate.check(suggestion(), ctx(signals({ sessions: none })))).toEqual({ pass: false, gate: "in_cloud" });
		const subjectMoving = [session({ id: "w1", moving: true })];
		expect(inCloudGate.check(suggestion({ subjectSessionId: "w1", targetSessionIds: ["w1"] }), ctx(signals({ sessions: subjectMoving })))).toEqual({ pass: false, gate: "in_cloud" });
		// A session the daemon no longer lists cannot move.
		expect(inCloudGate.check(suggestion({ targetSessionIds: ["gone"] }), ctx(signals({ sessions })))).toEqual({ pass: false, gate: "in_cloud" });
	});

	it("GitHub remote: only sessions whose project cloud can clone; unknown counts as no", () => {
		const twoProjects = [session({ id: "o1", kind: "orchestrator" }), session({ id: "w1", projectId: "gh" }), session({ id: "w2", projectId: "local" }), session({ id: "w3", projectId: "unknown" })];
		const projects = [{ id: "gh", githubRemote: true }, { id: "local", githubRemote: false }, { id: "unknown" }];
		const s = suggestion({ targetSessionIds: ["w1", "w2", "w3"] });
		expect(githubRemoteGate.check(s, ctx(signals({ sessions: twoProjects, projects })))).toEqual({ pass: true, targets: ["w1"] });
		expect(githubRemoteGate.check(suggestion({ targetSessionIds: ["w2"] }), ctx(signals({ sessions: twoProjects, projects })))).toEqual({ pass: false, gate: "no_github_remote" });
		expect(githubRemoteGate.check(suggestion({ targetSessionIds: ["w2"] }), ctx(signals({ sessions: twoProjects, projects, config: config({ requireGithubRemote: false }) })))).toEqual({ pass: true });
	});

	const checked = [
		session({ id: "o1", kind: "orchestrator", fitness: undefined }),
		session({ id: "ok" }),
		session({ id: "warn", fitness: { verdict: "warn", touches: 1 } }),
		session({ id: "block", fitness: { verdict: "block", touches: 3 } }),
		session({ id: "unchecked", fitness: undefined }),
		session({ id: "unknown", fitness: { verdict: "unknown", touches: 0 } }),
	];

	it("local dependency: fit workers are ticked, warn ones left for the person to tick, block ones stay here, unchecked ones wait", () => {
		const snapshot = signals({ sessions: checked });
		expect(localDependencyGate.check(suggestion({ targetSessionIds: ["ok", "warn", "block", "unchecked"] }), ctx(snapshot))).toEqual({
			pass: true,
			targets: ["ok", "warn"],
			split: { review: ["warn"], kept: ["block"], held: [] },
		});
		expect(localDependencyGate.check(suggestion({ targetSessionIds: ["ok"] }), ctx(snapshot))).toEqual({ pass: true });
		// Something to keep here is the person's call: the suggestion may show, with nothing ticked.
		expect(localDependencyGate.check(suggestion({ targetSessionIds: ["warn", "block"] }), ctx(snapshot))).toEqual({
			pass: true,
			targets: ["warn"],
			split: { review: ["warn"], kept: ["block"], held: [] },
		});
		// A worker that would break is never offered.
		expect(localDependencyGate.check(suggestion({ targetSessionIds: ["block"] }), ctx(snapshot))).toEqual({ pass: false, gate: "local_dependency" });
		// Not checked yet, or a check that could not be read: never moved, and the request waits for the check.
		expect(localDependencyGate.check(suggestion({ targetSessionIds: ["block", "unchecked"] }), ctx(snapshot))).toEqual({ pass: false, gate: "fitness_unknown" });
		expect(localDependencyGate.check(suggestion({ targetSessionIds: ["unknown"] }), ctx(snapshot))).toEqual({ pass: false, gate: "fitness_unknown" });
		// advise's probe about an orchestrator, which never moves.
		expect(localDependencyGate.check(suggestion({ subjectSessionId: "o1", targetSessionIds: ["o1"] }), ctx(snapshot))).toEqual({ pass: true });
	});

	it("local dependency: the orchestrator's own card moves only fit workers and holds the rest", () => {
		const snapshot = signals({ sessions: checked });
		const agent = (targetSessionIds: string[]) => suggestion({ ruleId: "agent_requested", targetSessionIds });
		expect(localDependencyGate.check(agent(["ok", "warn", "block", "unchecked"]), ctx(snapshot))).toEqual({
			pass: true,
			targets: ["ok"],
			split: { review: [], kept: [], held: ["warn", "block"] },
		});
		expect(localDependencyGate.check(agent(["warn", "block"]), ctx(snapshot))).toEqual({ pass: false, gate: "local_dependency", held: ["warn", "block"] });
		expect(localDependencyGate.check(agent(["warn", "unchecked"]), ctx(snapshot))).toEqual({ pass: false, gate: "fitness_unknown", held: ["warn"] });
	});

	it("carries what the person decides and what stays here on the suggestion that passes, recomputed on every pass", () => {
		const snapshot = signals({ sessions: [...checked, session({ id: "warn-stopped", running: false, fitness: { verdict: "warn", touches: 1 } })] });
		const result = applyGates(suggestion({ ruleId: "lid_closed", subjectSessionId: undefined, targetSessionIds: ["ok", "warn", "warn-stopped", "block"], workers: 4 }), ctx(snapshot));
		expect(result).toEqual({
			pass: true,
			suggestion: expect.objectContaining({ targetSessionIds: ["ok", "warn"], reviewSessionIds: ["warn"], keptSessionIds: ["block"], workers: 2 }),
		});
		if (!result.pass) return;
		expect(preselectedTargets(result.suggestion)).toEqual(["ok"]);
		expect(suggestionSessionIds(result.suggestion)).toEqual(["ok", "warn", "block"]);
		// An open card is gated again from what its rule proposed: a worker checked ok since is ticked, and what stays here still does.
		const now = signals({ sessions: checked.map((s) => (s.id === "warn" ? { ...s, fitness: { verdict: "ok" as const, touches: 0 } } : s)) });
		const again = applyGates(result.suggestion, ctx(now));
		expect(again.pass && again.suggestion.targetSessionIds).toEqual(["ok", "warn"]);
		expect(again.pass && again.suggestion.reviewSessionIds).toBeUndefined();
		expect(again.pass && again.suggestion.keptSessionIds).toEqual(["block"]);
		expect(applyGates(suggestion({ ruleId: "agent_requested", targetSessionIds: ["warn", "block"] }), ctx(snapshot))).toEqual({ pass: false, gate: "local_dependency", held: ["warn", "block"] });
	});

	it("applies the local dependency gate to every rule's suggestion and recounts the workers", () => {
		const checked = [session({ id: "o1", kind: "orchestrator" }), session({ id: "w1", fitness: { verdict: "block", touches: 2 } }), session({ id: "w2" })];
		for (const ruleId of ["agent_requested", "plan_workers_strain", "long_task_low_battery", "parallel_sessions", "lid_closed"]) {
			const result = applyGates(suggestion({ ruleId, subjectSessionId: undefined, workers: 2 }), ctx(signals({ sessions: checked })));
			expect(result).toEqual({ pass: true, suggestion: expect.objectContaining({ targetSessionIds: ["w2"], workers: 1 }) });
		}
	});

	it("needs at least one session to move", () => {
		expect(hasSessionsGate.check(suggestion({ targetSessionIds: [] }), ctx(signals()))).toEqual({ pass: false, gate: "no_sessions" });
	});

	it("applies every gate and recounts the workers it kept", () => {
		const some = [session({ id: "o1", kind: "orchestrator" }), session({ id: "w1", inCloud: true }), session({ id: "w2" })];
		const result = applyGates(suggestion({ workers: 2 }), ctx(signals({ sessions: some })));
		expect(result).toEqual({ pass: true, suggestion: expect.objectContaining({ targetSessionIds: ["w2"], workers: 1 }) });
	});

	it("reports the first gate that refuses", () => {
		const snapshot = signals({ userEnabled: false, history: { shown: {}, handledRequests: [], open: {}, snoozedUntil: NOW + 1 }, sessions });
		expect(applyGates(suggestion(), ctx(snapshot))).toEqual({ pass: false, gate: "user_switch_off" });
		expect(GATES.map((gate) => gate.id)).toEqual(["user_switch_off", "cloud_unavailable", "snoozed", "remote_host", "in_cloud", "no_github_remote", "local_dependency", "no_sessions", "session_cap", "mid_turn"]);
	});

	it("keys instances and caps", () => {
		expect(instanceKey(suggestion({ requestId: "r1" }))).toBe("plan_workers_strain:o1:r1");
		expect(capKey(suggestion())).toBe("session:o1");
		expect(capKey(suggestion({ ruleId: "lid_closed", subjectSessionId: undefined }))).toBe("app:lid_closed");
	});

	it("asks for sign-in only when not signed in", () => {
		expect(needsSignIn(signals({ cloudAccount: { cloudEnabled: true, signedIn: false } }))).toBe(true);
		expect(needsSignIn(signals())).toBe(false);
		expect(needsSignIn({})).toBe(true);
	});
});
