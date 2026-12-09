import type { CloudSuggestionRule } from "../types";
import { movableLocalSessions } from "../sessions";

export const LID_CLOSED = "lid_closed";

/**
 * The user keeps this Mac awake with the lid closed: under that setting, offer
 * moving the running agents to Orchestrator Cloud instead, which keeps them
 * working while the Mac sleeps without the battery cost.
 */
export const lidClosedRule: CloudSuggestionRule = {
	id: LID_CLOSED,
	signals: ["lidClosedKeepAwake", "sessions"],
	priority: 10,
	surface: "lid_setting",
	evaluate({ config, signals }) {
		if (!config.lidClosed || signals.lidClosedKeepAwake !== true) return null;
		const targets = movableLocalSessions(signals.sessions ?? []);
		if (targets.length === 0) return null;
		return {
			ruleId: LID_CLOSED,
			surface: "lid_setting",
			priority: 10,
			targetSessionIds: targets.map((session) => session.id),
			reason: { runningSessions: targets.length },
		};
	},
};
