import type { CloudSuggestion, CloudSuggestionRule } from "../types";
import { strainOf } from "../strain";

export const PLAN_WORKERS_STRAIN = "plan_workers_strain";

/**
 * An orchestrator just started at least workersMin workers while this Mac is
 * strained (memory at or over memoryUsedPct, or on battery when onBattery):
 * offer to run those workers in Orchestrator Cloud, in the orchestrator's chat.
 */
export const planWorkersStrainRule: CloudSuggestionRule = {
	id: PLAN_WORKERS_STRAIN,
	signals: ["workerBursts", "memory", "power"],
	priority: 50,
	surface: "orchestrator_chat",
	evaluate({ config, signals }) {
		const strain = strainOf(signals, config);
		if (!strain.strained) return null;
		const suggestions: CloudSuggestion[] = [];
		for (const burst of signals.workerBursts ?? []) {
			if (burst.workerIds.length < config.workersMin) continue;
			suggestions.push({
				ruleId: PLAN_WORKERS_STRAIN,
				surface: "orchestrator_chat",
				priority: 50,
				subjectSessionId: burst.orchestratorId,
				projectId: burst.projectId,
				targetSessionIds: [...burst.workerIds],
				workers: burst.workerIds.length,
				reason: strain.reason,
			});
		}
		return suggestions;
	},
};
