// @vitest-environment node
import { describe, expect, it } from "vitest";
import { buildStateReport, sessionVerdicts } from "../report";
import { config, NOW, session, signals } from "./fixtures";

describe("state report for ao cloud advise", () => {
	it("reports coarse signals, thresholds and the strain verdict", () => {
		const report = buildStateReport(
			signals({ memory: { usedPct: 90, pressure: "warn" }, power: { onBattery: true, batteryPct: 40, charging: false }, thermal: "fair", lidClosedKeepAwake: true, runningLocalSessions: 3, entitlement: { entitled: false, freeCloud: { enabled: true, eligible: true, minutesTotal: 60, minutesUsed: 10, minutesLeft: 50, exhausted: false, idlePauseMinutes: 5 } } }),
			config(),
			NOW,
			[],
		);
		expect(report.signals).toEqual({
			memoryUsedPct: 90,
			memoryPressure: "warn",
			onBattery: true,
			batteryPct: 40,
			charging: false,
			thermal: "fair",
			lidClosedKeepAwake: true,
			runningLocalSessions: 3,
			signedIn: true,
			entitled: false,
			freeCloudMinutesLeft: 50,
			strained: true,
			strainMemory: true,
			strainBattery: true,
		});
		expect(report.config).toMatchObject({ enabled: true, userEnabled: true, workersMin: 4, memoryUsedPct: 85, maxPerSession: 1 });
	});

	it("reports free minutes only when they can be used", () => {
		const unused = { enabled: true, eligible: true, minutesTotal: 60, minutesUsed: 0, minutesLeft: 60, exhausted: false, idlePauseMinutes: 5 };
		const minutes = (entitled: boolean, change = {}) =>
			buildStateReport(signals({ entitlement: { entitled, freeCloud: { ...unused, ...change } } }), config(), NOW, []).signals.freeCloudMinutesLeft;
		expect(minutes(false)).toBe(60);
		expect(minutes(false, { eligible: false, exhausted: true, minutesLeft: 0 })).toBe(0);
		expect(minutes(true, { eligible: false })).toBeUndefined();
		expect(minutes(true, { eligible: false, exhausted: true, minutesLeft: 0 })).toBeUndefined();
		expect(minutes(false, { eligible: false })).toBeUndefined();
	});

	it("says, per running local session, whether a suggestion would show, ignoring its own turn", () => {
		const sessions = [
			session({ id: "o1", kind: "orchestrator", turnInProgress: true }),
			session({ id: "o2", kind: "orchestrator", projectId: "p3" }),
			session({ id: "w9", running: false }),
			session({ id: "r1", remoteHost: true }),
		];
		const verdicts = sessionVerdicts(signals({ sessions, projects: [{ id: "p1", githubRemote: true }, { id: "p3", githubRemote: false }] }), config(), NOW, [
			{ ruleId: "plan_workers_strain", surface: "orchestrator_chat", priority: 50, subjectSessionId: "o1", targetSessionIds: ["w1"], reason: {} },
		]);
		expect(verdicts).toEqual([
			{ sessionId: "o1", wouldShow: true, showing: "plan_workers_strain" },
			{ sessionId: "o2", wouldShow: false, blockedBy: "no_github_remote" },
		]);
	});

	it("reports the switch being off", () => {
		const verdicts = sessionVerdicts(signals({ userEnabled: false, sessions: [session({ id: "o1", kind: "orchestrator" })] }), config(), NOW, []);
		expect(verdicts).toEqual([{ sessionId: "o1", wouldShow: false, blockedBy: "user_switch_off" }]);
	});
});
