// Gates every suggestion passes, whatever rule produced it. Each gate is a
// pure function: it lets the suggestion through, narrows the sessions it
// would move, or blocks it with a reason that `ao cloud advise` and the tests
// can name. Order matters only for which reason is reported first.

import type { CloudSuggestion, SessionFact, SignalSnapshot } from "./types";
import type { CloudSuggestionsConfig } from "./config";

/** Reported as the rule when an agent that ran out of disk or memory is offered the cloud. */
export const AGENT_STOPPED = "agent_stopped";

export type GateId =
	| "user_switch_off"
	| "cloud_unavailable"
	| "snoozed"
	| "session_cap"
	| "mid_turn"
	| "remote_host"
	| "in_cloud"
	| "no_github_remote"
	| "no_sessions";

export interface GateContext {
	now: number;
	config: CloudSuggestionsConfig;
	signals: SignalSnapshot;
	/** Suggestions already showing (by instance key): they keep their place past the cap. */
	openKeys: ReadonlySet<string>;
	/** Shown counts for subjects without a session, which reset when the app starts. */
	appShown: Readonly<Record<string, number>>;
}

export type GateOutcome = { pass: true; targets?: string[] } | { pass: false; gate: GateId };

export interface Gate {
	id: GateId;
	check(suggestion: CloudSuggestion, ctx: GateContext): GateOutcome;
}

const PASS: GateOutcome = { pass: true };

function block(gate: GateId): GateOutcome {
	return { pass: false, gate };
}

function sessionById(ctx: GateContext): Map<string, SessionFact> {
	return new Map((ctx.signals.sessions ?? []).map((session) => [session.id, session]));
}

/** The key one shown suggestion is remembered by: the same rule about the same subject (and agent request) is the same suggestion. */
export function instanceKey(suggestion: Pick<CloudSuggestion, "ruleId" | "subjectSessionId" | "requestId">): string {
	return [suggestion.ruleId, suggestion.subjectSessionId ?? "", suggestion.requestId ?? ""].join(":");
}

/** What the per-session cap counts against: the subject session, or the rule for suggestions about this Mac as a whole. */
export function capKey(suggestion: Pick<CloudSuggestion, "ruleId" | "subjectSessionId">): string {
	return suggestion.subjectSessionId ? `session:${suggestion.subjectSessionId}` : `app:${suggestion.ruleId}`;
}

export const userSwitchGate: Gate = {
	id: "user_switch_off",
	check: (_s, ctx) => (ctx.signals.userEnabled === false ? block("user_switch_off") : PASS),
};

/**
 * Cloud must be on in this app and offered by the server (the suggestions
 * switch in offering.cloudSuggestions, and an offering with somewhere to run).
 * Signed out, the offering is unknown and the suggestion may show: accepting
 * signs in first.
 */
export const cloudOfferingGate: Gate = {
	id: "cloud_unavailable",
	check: (_s, ctx) => {
		const account = ctx.signals.cloudAccount;
		if (!ctx.config.enabled || !account?.cloudEnabled) return block("cloud_unavailable");
		if (account.signedIn && account.offeringAvailable === false) return block("cloud_unavailable");
		return PASS;
	},
};

export const snoozeGate: Gate = {
	id: "snoozed",
	check: (_s, ctx) => {
		const until = ctx.signals.history?.snoozedUntil;
		return until !== undefined && until > ctx.now ? block("snoozed") : PASS;
	},
};

/** At most maxPerSession suggestions per subject; one already showing keeps showing until answered. */
export const sessionCapGate: Gate = {
	id: "session_cap",
	check: (s, ctx) => {
		if (ctx.openKeys.has(instanceKey(s))) return PASS;
		const key = capKey(s);
		const shown = s.subjectSessionId ? ctx.signals.history?.shown[key] ?? 0 : ctx.appShown[key] ?? 0;
		return shown >= ctx.config.maxPerSession ? block("session_cap") : PASS;
	},
};

/**
 * Never while the session it is about is in a turn: the card would land in
 * the middle of a streaming reply, and the move it offers stops that agent.
 * It shows once the turn ends.
 */
export const midTurnGate: Gate = {
	id: "mid_turn",
	check: (s, ctx) => {
		if (!s.subjectSessionId) return PASS;
		return sessionById(ctx).get(s.subjectSessionId)?.turnInProgress ? block("mid_turn") : PASS;
	},
};

/** Only about this Mac: never for a remote host's sessions, nor while a remote host is in view. */
export const remoteHostGate: Gate = {
	id: "remote_host",
	check: (s, ctx) => {
		if (ctx.signals.remoteHost) return block("remote_host");
		const sessions = sessionById(ctx);
		if (s.subjectSessionId && sessions.get(s.subjectSessionId)?.remoteHost) return block("remote_host");
		const targets = s.targetSessionIds.filter((id) => !sessions.get(id)?.remoteHost);
		return targets.length === 0 ? block("remote_host") : { pass: true, targets };
	},
};

/** Never for sessions already in Orchestrator Cloud or moving there. */
export const inCloudGate: Gate = {
	id: "in_cloud",
	check: (s, ctx) => {
		const sessions = sessionById(ctx);
		const subject = s.subjectSessionId ? sessions.get(s.subjectSessionId) : undefined;
		if (subject && (subject.inCloud || (subject.moving && s.targetSessionIds.includes(subject.id)))) return block("in_cloud");
		const targets = s.targetSessionIds.filter((id) => {
			const session = sessions.get(id);
			return session !== undefined && !session.inCloud && !session.moving;
		});
		return targets.length === 0 ? block("in_cloud") : { pass: true, targets };
	},
};

/** With requireGithubRemote, only sessions whose project cloud can clone (a GitHub remote; unknown counts as no). */
export const githubRemoteGate: Gate = {
	id: "no_github_remote",
	check: (s, ctx) => {
		if (!ctx.config.requireGithubRemote) return PASS;
		const sessions = sessionById(ctx);
		const remotes = new Map((ctx.signals.projects ?? []).map((project) => [project.id, project.githubRemote]));
		const targets = s.targetSessionIds.filter((id) => {
			const projectId = sessions.get(id)?.projectId ?? s.projectId;
			return projectId !== undefined && remotes.get(projectId) === true;
		});
		return targets.length === 0 ? block("no_github_remote") : { pass: true, targets };
	},
};

/**
 * Needs a running session to move. Rules offer only running ones, but a card
 * on screen keeps its sessions while it waits for an answer: one that stopped
 * meanwhile is dropped (the move would skip it), and the card with it once
 * none runs.
 */
export const hasSessionsGate: Gate = {
	id: "no_sessions",
	check: (s, ctx) => {
		const sessions = sessionById(ctx);
		const targets = s.targetSessionIds.filter((id) => sessions.get(id)?.running !== false);
		if (targets.length === 0) return block("no_sessions");
		return targets.length === s.targetSessionIds.length ? PASS : { pass: true, targets };
	},
};

/** Every gate, in the order their reasons are reported. Add a gate here to apply it to every rule. */
export const GATES: readonly Gate[] = [
	userSwitchGate,
	cloudOfferingGate,
	snoozeGate,
	remoteHostGate,
	inCloudGate,
	githubRemoteGate,
	hasSessionsGate,
	sessionCapGate,
	midTurnGate,
];

/**
 * The gates of an offer to move an agent that has already stopped: whether the
 * person wants to be asked and whether the move can work. Snoozes, caps and
 * turns are about interrupting someone, which the stop already did.
 */
const STOPPED_AGENT_GATES: readonly Gate[] = [userSwitchGate, cloudOfferingGate, remoteHostGate, inCloudGate, githubRemoteGate];

export type GateResult = { pass: true; suggestion: CloudSuggestion } | { pass: false; gate: GateId };

/** Runs every gate; the suggestion that passes carries only the sessions the gates kept. */
export function applyGates(suggestion: CloudSuggestion, ctx: GateContext, gates: readonly Gate[] = GATES): GateResult {
	let current = suggestion;
	for (const gate of gates) {
		const outcome = gate.check(current, ctx);
		if (!outcome.pass) return { pass: false, gate: outcome.gate };
		if (outcome.targets) current = { ...current, targetSessionIds: outcome.targets, workers: current.workers === undefined ? undefined : outcome.targets.length };
	}
	return { pass: true, suggestion: current };
}

/** Of these stopped sessions, the ones Orchestrator Cloud can be offered for now. */
export function stoppedAgentTargets(signals: SignalSnapshot, sessionIds: readonly string[], now: number): string[] {
	if (!signals.config || sessionIds.length === 0) return [];
	const probe: CloudSuggestion = { ruleId: AGENT_STOPPED, surface: "session_banner", priority: 0, targetSessionIds: [...sessionIds], reason: {} };
	const result = applyGates(probe, { now, config: signals.config, signals, openKeys: new Set(), appShown: {} }, STOPPED_AGENT_GATES);
	return result.pass ? result.suggestion.targetSessionIds : [];
}

/** Accepting needs a Cloud sign-in first. */
export function needsSignIn(signals: SignalSnapshot): boolean {
	return signals.cloudAccount?.signedIn !== true;
}
