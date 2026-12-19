import { DEFAULT_CLOUD_SUGGESTIONS_CONFIG, type CloudSuggestionsConfig } from "../config";
import { emptyHistory } from "../history";
import type { CloudSuggestion, ProjectFact, SessionFact, SignalSnapshot } from "../types";

export const NOW = Date.UTC(2026, 11, 4, 12, 0, 0);
export const MIN = 60_000;

/** A session every gate passes: a worker the daemon checked and found nothing in that needs this computer. */
export function session(overrides: Partial<SessionFact> & { id: string }): SessionFact {
	return {
		projectId: "p1",
		kind: "worker",
		running: true,
		turnInProgress: false,
		startedAt: NOW - 5 * MIN,
		inCloud: false,
		moving: false,
		remoteHost: false,
		fitness: { verdict: "ok", touches: 0 },
		...overrides,
	};
}

export function config(overrides: Partial<CloudSuggestionsConfig> = {}): CloudSuggestionsConfig {
	return { ...DEFAULT_CLOUD_SUGGESTIONS_CONFIG, ...overrides };
}

/** A snapshot where every gate passes: signed in, cloud on, the project on GitHub. */
export function signals(overrides: SignalSnapshot = {}): SignalSnapshot {
	const projects: ProjectFact[] = [{ id: "p1", githubRemote: true }, { id: "p2", githubRemote: true }];
	return {
		config: config(),
		userEnabled: true,
		history: emptyHistory(),
		cloudAccount: { cloudEnabled: true, signedIn: true, orgId: "org-1", offeringAvailable: true },
		entitlement: { entitled: false, freeCloud: null },
		remoteHost: false,
		agentRequests: [],
		memory: { usedPct: 50 },
		power: { onBattery: false, batteryPct: 80, charging: true },
		sessions: [],
		projects,
		runningLocalSessions: 0,
		workerBursts: [],
		lidClosedKeepAwake: false,
		...overrides,
	};
}

export function suggestion(overrides: Partial<CloudSuggestion> = {}): CloudSuggestion {
	return {
		ruleId: "plan_workers_strain",
		surface: "orchestrator_chat",
		priority: 50,
		subjectSessionId: "o1",
		projectId: "p1",
		targetSessionIds: ["w1", "w2"],
		workers: 2,
		reason: { memoryUsedPct: 90 },
		...overrides,
	};
}
