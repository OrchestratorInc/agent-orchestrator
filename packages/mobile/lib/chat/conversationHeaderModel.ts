import type { DashboardSession, OrchestratorLink } from "../api";
import type { WorkerRowIndicator } from "../workerRowMarker";
import { INDICATOR_WORDS } from "../workerRowPullRequest";

/**
 * The project line under a local chat's title. It is never empty: a worker
 * whose project is still loading (or was deleted) shows the project id rather
 * than a bare state dot, and a worker without a project reads "Standalone".
 */
export function conversationProjectLabel(
	session: DashboardSession | OrchestratorLink,
	projects: readonly { id: string; name?: string | null }[],
): string {
	if ("projectName" in session) return session.projectName || session.projectId;
	if (!session.projectId) return "Standalone";
	return projects.find((project) => project.id === session.projectId)?.name || session.projectId;
}

/** The mark under a chat's title: its worker row's, or a quiet dot while the agent is not there to answer. */
export type ConversationMark = WorkerRowIndicator | "quiet";

/**
 * `waiting`: the chat holds a question or an approval for the reader. The chat
 * hears its agent before the board does, so its own state wins over the row's
 * working mark.
 */
export function conversationMark({ state, indicator, waiting }: { state?: string; indicator: WorkerRowIndicator; waiting: boolean }): ConversationMark {
	if (waiting) return "input";
	const working = indicator === "working" || indicator === "fixing_ci";
	if (state === "busy") return working ? indicator : "working";
	if (state && state !== "ready") return "quiet";
	return state && working ? null : indicator;
}

/** What screen readers hear for the mark, where it says more than the agent's own state. */
export function conversationMarkLabel(mark: ConversationMark): string | undefined {
	if (mark === null || mark === "quiet") return undefined;
	return mark === "input" ? "Needs input" : mark === "attention" ? "Needs attention" : INDICATOR_WORDS[mark];
}
