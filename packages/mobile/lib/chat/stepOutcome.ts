import { nonzeroExit } from "../../../shared/chat/activity-summary";
import type { ConversationActivity } from "./types";

export type StepOutcome = { tone: "exit" | "failed" | "stopped"; text: string };

/**
 * How a finished step ended, in words: "exit 1" for a command that exited non-zero
 * (a grep with no match is not an error), "failed", "outcome unknown", "stopped".
 * A step that finished fine has none. An edit's line counts sit beside this, never
 * in its place, so an interrupted edit still says how it ended.
 */
export function stepOutcome(activity: ConversationActivity, failed: boolean): StepOutcome | undefined {
	const exit = nonzeroExit(activity);
	if (exit !== undefined) return { tone: "exit", text: `exit ${exit}` };
	if (failed) return { tone: "failed", text: "failed" };
	if ((activity.status as string) === "recovered") return { tone: "stopped", text: "outcome unknown" };
	if (activity.status === "cancelled") return { tone: "stopped", text: "stopped" };
	return undefined;
}
