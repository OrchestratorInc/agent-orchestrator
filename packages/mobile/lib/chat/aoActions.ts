import type { StepActivity } from "../../../shared/chat/step-activity";

/** Orchestrator's own actions, worded as the desktop words them. */
const ACTION_LABELS: Record<string, string> = {
	"session.spawned": "Spawned an agent",
	"session.terminated": "Terminated an agent",
	"session.renamed": "Renamed a session",
	"session.restored": "Restored a session",
	"session.agent_switched": "Switched the agent",
	"pull_request.claimed": "Claimed a pull request",
	"pull_request.created": "Created a pull request",
};

const ACTION_COUNTS: Record<string, (count: number) => string> = {
	"session.spawned": (n) => `Spawned ${n} ${n === 1 ? "agent" : "agents"}`,
	"session.terminated": (n) => `Terminated ${n} ${n === 1 ? "agent" : "agents"}`,
	"session.renamed": (n) => `Renamed ${n} ${n === 1 ? "session" : "sessions"}`,
	"session.restored": (n) => `Restored ${n} ${n === 1 ? "session" : "sessions"}`,
	"session.agent_switched": (n) => `Switched the agent ${n} ${n === 1 ? "time" : "times"}`,
	"pull_request.claimed": (n) => `Claimed ${n} ${n === 1 ? "pull request" : "pull requests"}`,
	"pull_request.created": (n) => `Created ${n} ${n === 1 ? "pull request" : "pull requests"}`,
};

function actionName(activity: StepActivity): string {
	const action = (activity.detail as Record<string, unknown> | undefined)?.action;
	return typeof action === "string" ? action : "";
}

function actionLine(name: string, count: number): string {
	const counted = ACTION_COUNTS[name];
	if (counted) return count === 1 ? ACTION_LABELS[name]! : counted(count);
	return count === 1 ? "Performed an action" : `Performed ${count} actions`;
}

/** "Spawned 2 agents · Created a pull request", in the order they first happened. */
export function summarizeAOActions(activities: readonly StepActivity[]): string {
	const counts = new Map<string, number>();
	for (const activity of activities) {
		const name = actionName(activity);
		counts.set(name, (counts.get(name) ?? 0) + 1);
	}
	return [...counts].map(([name, count]) => actionLine(name, count)).join(" · ");
}
