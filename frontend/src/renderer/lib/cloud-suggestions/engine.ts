// One evaluation: every rule proposes suggestions from the signals, open
// suggestions keep their place, every gate runs, and one suggestion wins each
// place on screen. Pure: the same input always gives the same output.

import { DEFAULT_CLOUD_SUGGESTIONS_CONFIG, type CloudSuggestionsConfig } from "./config";
import { applyGates, GATES, instanceKey, type Gate, type GateContext, type GateId } from "./gates";
import { CLOUD_SUGGESTION_RULES } from "./rules/registry";
import type { CloudSuggestion, CloudSuggestionRule, SignalSnapshot } from "./types";

export { OPEN_SUGGESTION_TTL_MS } from "./history";
import { OPEN_SUGGESTION_TTL_MS } from "./history";

export interface EvaluationInput {
	now: number;
	signals: SignalSnapshot;
	/** Shown counts for suggestions about this Mac as a whole, which reset when the app starts. */
	appShown?: Readonly<Record<string, number>>;
	rules?: readonly CloudSuggestionRule[];
	gates?: readonly Gate[];
}

export interface Decision {
	ruleId: string;
	subjectSessionId?: string;
	requestId?: string;
	/** Why it is not on screen; undefined for a visible suggestion. */
	blockedBy?: GateId | "missing_signals" | "rule_failed" | "outranked";
	/** It was already on screen (an open card), so the person may still answer it. */
	open?: boolean;
	/** A session it is about is moving now (its move dialog is open), which may still end without a move. */
	moving?: boolean;
	/** agent_requested: workers it would have moved that the local dependency gate held here. */
	held?: string[];
}

export interface Evaluation {
	config: CloudSuggestionsConfig;
	/** At most one per place (surface and subject), highest priority first. */
	visible: CloudSuggestion[];
	/** Every candidate and what became of it, for advise and tests. */
	decisions: Decision[];
}

function decision(suggestion: Pick<CloudSuggestion, "ruleId" | "subjectSessionId" | "requestId">, blockedBy?: Decision["blockedBy"]): Decision {
	const out: Decision = { ruleId: suggestion.ruleId };
	if (suggestion.subjectSessionId) out.subjectSessionId = suggestion.subjectSessionId;
	if (suggestion.requestId) out.requestId = suggestion.requestId;
	if (blockedBy) out.blockedBy = blockedBy;
	return out;
}

/** Whether a session the suggestion is about (its subject or a target) is moving now. */
function touchesMovingSession(suggestion: CloudSuggestion, signals: SignalSnapshot): boolean {
	const ids = new Set([...(suggestion.subjectSessionId ? [suggestion.subjectSessionId] : []), ...suggestion.targetSessionIds]);
	return (signals.sessions ?? []).some((session) => ids.has(session.id) && session.moving);
}

/** Runs one rule, or explains why it could not. */
export function runRule(rule: CloudSuggestionRule, now: number, config: CloudSuggestionsConfig, signals: SignalSnapshot): CloudSuggestion[] | Decision {
	if (rule.signals.some((id) => signals[id] === undefined)) return { ruleId: rule.id, blockedBy: "missing_signals" };
	try {
		const out = rule.evaluate({ now, config, signals });
		return out === null ? [] : Array.isArray(out) ? out : [out];
	} catch {
		return { ruleId: rule.id, blockedBy: "rule_failed" };
	}
}

export function evaluateSuggestions(input: EvaluationInput): Evaluation {
	const { now, signals, rules = CLOUD_SUGGESTION_RULES, gates = GATES } = input;
	const config = signals.config ?? DEFAULT_CLOUD_SUGGESTIONS_CONFIG;
	const decisions: Decision[] = [];
	const candidates = new Map<string, { suggestion: CloudSuggestion; open: boolean }>();

	for (const rule of rules) {
		const result = runRule(rule, now, config, signals);
		if (!Array.isArray(result)) {
			decisions.push(result);
			continue;
		}
		for (const suggestion of result) candidates.set(instanceKey(suggestion), { suggestion, open: false });
	}
	// A suggestion on screen keeps its place while its sessions can still move,
	// even if what triggered it has eased (memory dips, a charger goes in), so
	// a card never vanishes while it is being read. The rule's fresh version
	// wins when it still fires.
	const openKeys = new Set<string>();
	for (const [key, open] of Object.entries(signals.history?.open ?? {})) {
		if (now - open.openedAt > OPEN_SUGGESTION_TTL_MS) continue;
		if (!rules.some((rule) => rule.id === open.suggestion.ruleId)) continue;
		openKeys.add(key);
		const fresh = candidates.get(key);
		candidates.set(key, { suggestion: fresh?.suggestion ?? open.suggestion, open: true });
	}

	const ctx: GateContext = { now, config, signals, openKeys, appShown: input.appShown ?? {} };
	const passed: { suggestion: CloudSuggestion; open: boolean }[] = [];
	for (const { suggestion, open } of candidates.values()) {
		const result = applyGates(suggestion, ctx, gates);
		if (result.pass) passed.push({ suggestion: result.suggestion, open });
		else {
			const blocked = decision(suggestion, result.gate);
			if (open) blocked.open = true;
			if (result.held) blocked.held = result.held;
			if (touchesMovingSession(suggestion, signals)) blocked.moving = true;
			decisions.push(blocked);
		}
	}

	// Open suggestions first (a card on screen is never replaced), then by
	// priority. One suggestion per place, and a session is offered by one
	// suggestion at a time; the lid-closed row lives in Settings and does
	// not compete.
	passed.sort((a, b) => Number(b.open) - Number(a.open) || b.suggestion.priority - a.suggestion.priority || a.suggestion.ruleId.localeCompare(b.suggestion.ruleId));
	const places = new Set<string>();
	const claimed = new Set<string>();
	const visible: CloudSuggestion[] = [];
	for (const { suggestion } of passed) {
		const place = `${suggestion.surface}:${suggestion.subjectSessionId ?? ""}`;
		const competes = suggestion.surface !== "lid_setting";
		if (places.has(place) || (competes && suggestion.targetSessionIds.some((id) => claimed.has(id)))) {
			decisions.push(decision(suggestion, "outranked"));
			continue;
		}
		places.add(place);
		if (competes) for (const id of suggestion.targetSessionIds) claimed.add(id);
		visible.push(suggestion);
		decisions.push(decision(suggestion));
	}
	return { config, visible, decisions };
}
