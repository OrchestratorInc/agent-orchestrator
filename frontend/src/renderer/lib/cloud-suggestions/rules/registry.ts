// Every rule the engine evaluates. To add a rule, write a file next to these
// that exports a CloudSuggestionRule and list it here; the gates, caps,
// telemetry and surfaces apply to it without further wiring.

import { AGENT_STOPPED } from "../gates";
import type { CloudSuggestionRule } from "../types";
import { agentRequestedRule } from "./agent-requested";
import { lidClosedRule } from "./lid-closed";
import { longTaskLowBatteryRule } from "./long-task-low-battery";
import { parallelSessionsRule } from "./parallel-sessions";
import { planWorkersStrainRule } from "./plan-workers-strain";

export const CLOUD_SUGGESTION_RULES: readonly CloudSuggestionRule[] = [
	agentRequestedRule,
	planWorkersStrainRule,
	longTaskLowBatteryRule,
	parallelSessionsRule,
	lidClosedRule,
];

/** Rule ids, for telemetry: anything else reports as "other". The stopped-agent notice offers the move without a rule. */
export const CLOUD_SUGGESTION_RULE_IDS: readonly string[] = [...CLOUD_SUGGESTION_RULES.map((rule) => rule.id), AGENT_STOPPED];
