import type { CloudSuggestion, CloudSuggestionRule } from "../types";
import { movableLocalSessions, runMinutes } from "../sessions";

export const LONG_TASK_LOW_BATTERY = "long_task_low_battery";

/**
 * A session has run longer than longSessionMinutes while the battery is under
 * batteryLowPct and not charging: offer, inside that session, to continue it
 * in Orchestrator Cloud before the battery cuts it off.
 */
export const longTaskLowBatteryRule: CloudSuggestionRule = {
	id: LONG_TASK_LOW_BATTERY,
	signals: ["sessions", "power"],
	priority: 40,
	surface: "session_banner",
	evaluate({ now, config, signals }) {
		const power = signals.power;
		if (power?.batteryPct === undefined || power.charging !== false) return null;
		if (power.batteryPct >= config.batteryLowPct) return null;
		const suggestions: CloudSuggestion[] = [];
		for (const session of movableLocalSessions(signals.sessions ?? [])) {
			const minutes = runMinutes(session, now);
			if (minutes === undefined || minutes <= config.longSessionMinutes) continue;
			suggestions.push({
				ruleId: LONG_TASK_LOW_BATTERY,
				surface: "session_banner",
				priority: 40,
				subjectSessionId: session.id,
				projectId: session.projectId,
				targetSessionIds: [session.id],
				reason: { batteryPct: power.batteryPct, runMinutes: minutes },
			});
		}
		return suggestions;
	},
};
