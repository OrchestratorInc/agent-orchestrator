// What the app tells the daemon, so `ao cloud advise` can answer an agent:
// coarse signals, the thresholds, and for each local session whether a
// suggestion about it would show if its agent asked now.

import type { CloudSuggestionsConfig } from "./config";
import { applyGates, GATES, midTurnGate, type GateContext } from "./gates";
import { AGENT_REQUESTED } from "./rules/agent-requested";
import { strainOf } from "./strain";
import type { CloudSuggestion, SignalSnapshot } from "./types";

export interface StateReport {
	signals: {
		memoryUsedPct?: number;
		memoryPressure?: "normal" | "warn" | "critical";
		onBattery?: boolean;
		batteryPct?: number;
		charging?: boolean;
		thermal?: "nominal" | "fair" | "serious" | "critical";
		lidClosedKeepAwake?: boolean;
		runningLocalSessions: number;
		signedIn: boolean;
		entitled?: boolean;
		freeCloudMinutesLeft?: number;
		strained: boolean;
		strainMemory: boolean;
		strainBattery: boolean;
		diskFreeGb?: number;
		strainDisk: boolean;
	};
	config: Omit<CloudSuggestionsConfig, "lidClosed"> & { userEnabled: boolean };
	sessions: { sessionId: string; wouldShow: boolean; blockedBy?: string; showing?: string }[];
}

/**
 * For each running local session, whether an agent asking now would get a
 * suggestion: every gate but mid-turn (an agent asks during its own turn; the
 * card waits for the turn to end) runs on a suggestion about that session.
 */
export function sessionVerdicts(
	signals: SignalSnapshot,
	config: CloudSuggestionsConfig,
	now: number,
	visible: readonly CloudSuggestion[],
	appShown: Readonly<Record<string, number>> = {},
): StateReport["sessions"] {
	const ctx: GateContext = { now, config, signals, openKeys: new Set(), appShown };
	const gates = GATES.filter((gate) => gate !== midTurnGate);
	const verdicts: StateReport["sessions"] = [];
	for (const session of signals.sessions ?? []) {
		if (!session.running || session.remoteHost) continue;
		const probe: CloudSuggestion = {
			ruleId: AGENT_REQUESTED,
			surface: "orchestrator_chat",
			priority: 0,
			subjectSessionId: session.id,
			projectId: session.projectId,
			targetSessionIds: [session.id],
			reason: {},
		};
		const result = applyGates(probe, ctx, gates);
		const showing = visible.find((suggestion) => suggestion.subjectSessionId === session.id)?.ruleId;
		const verdict: StateReport["sessions"][number] = result.pass ? { sessionId: session.id, wouldShow: true } : { sessionId: session.id, wouldShow: false, blockedBy: result.gate };
		if (showing) verdict.showing = showing;
		verdicts.push(verdict);
	}
	return verdicts;
}

export function buildStateReport(
	signals: SignalSnapshot,
	config: CloudSuggestionsConfig,
	now: number,
	visible: readonly CloudSuggestion[],
	appShown?: Readonly<Record<string, number>>,
): StateReport {
	const strain = strainOf(signals, config);
	const report: StateReport = {
		signals: {
			runningLocalSessions: signals.runningLocalSessions ?? 0,
			signedIn: signals.cloudAccount?.signedIn === true,
			strained: strain.strained,
			strainMemory: strain.memory,
			strainBattery: strain.battery,
			strainDisk: strain.disk,
		},
		config: {
			enabled: config.enabled,
			userEnabled: signals.userEnabled !== false,
			workersMin: config.workersMin,
			memoryUsedPct: config.memoryUsedPct,
			diskFreeGb: config.diskFreeGb,
			onBattery: config.onBattery,
			parallelSessionsMin: config.parallelSessionsMin,
			longSessionMinutes: config.longSessionMinutes,
			batteryLowPct: config.batteryLowPct,
			snoozeDays: config.snoozeDays,
			maxPerSession: config.maxPerSession,
			requireGithubRemote: config.requireGithubRemote,
		},
		sessions: sessionVerdicts(signals, config, now, visible, appShown),
	};
	const out = report.signals;
	if (signals.memory) out.memoryUsedPct = signals.memory.usedPct;
	if (signals.memory?.pressure) out.memoryPressure = signals.memory.pressure;
	if (signals.disk) out.diskFreeGb = Math.round(signals.disk.freeGb * 10) / 10;
	if (signals.power?.onBattery !== undefined) out.onBattery = signals.power.onBattery;
	if (signals.power?.batteryPct !== undefined) out.batteryPct = signals.power.batteryPct;
	if (signals.power?.charging !== undefined) out.charging = signals.power.charging;
	if (signals.thermal) out.thermal = signals.thermal;
	if (signals.lidClosedKeepAwake !== undefined) out.lidClosedKeepAwake = signals.lidClosedKeepAwake;
	if (signals.entitlement) out.entitled = signals.entitlement.entitled;
	if (signals.entitlement?.freeCloud?.enabled) out.freeCloudMinutesLeft = signals.entitlement.freeCloud.minutesLeft;
	return report;
}
