// AO Cloud runs: one orchestrator-file recipe's items, each a session of the
// project, queued by the control plane (`ao run`). Offered when the
// organization's offering lists the runs feature; the sidebar then shows a
// run's sessions under one group row instead of among the project's own.

import type { CloudCpRun } from "./cloud-cp/types";
import type { WorkspaceSession } from "../types/workspace";

/** A run's sessions, in the order its items started. */
export type CloudRunSessionGroup = {
	runId: string;
	sessions: WorkspaceSession[];
};

/**
 * Splits a project's listed sessions into run groups and the rest. Off (the
 * organization's offering has no runs), every session stays in the rest, so
 * the list is exactly what it was. Groups keep the order their first session
 * had in `sessions`; a group's sessions are ordered by when they started, the
 * order the run took its items in.
 */
export function groupRunSessions(
	sessions: readonly WorkspaceSession[],
	enabled: boolean,
): { groups: CloudRunSessionGroup[]; rest: WorkspaceSession[] } {
	if (!enabled) return { groups: [], rest: [...sessions] };
	const byRun = new Map<string, WorkspaceSession[]>();
	const rest: WorkspaceSession[] = [];
	for (const session of sessions) {
		const runId = session.cloud?.run?.id;
		if (!runId) {
			rest.push(session);
			continue;
		}
		const group = byRun.get(runId);
		if (group) group.push(session);
		else byRun.set(runId, [session]);
	}
	const groups = [...byRun.entries()].map(([runId, members]) => ({
		runId,
		sessions: [...members].sort((a, b) => startedAt(a) - startedAt(b) || a.id.localeCompare(b.id)),
	}));
	return { groups, rest };
}

// A session with no start time on record sorts first.
function startedAt(session: WorkspaceSession): number {
	return Date.parse(session.createdAt ?? "") || 0;
}

const ACTIVE_RUN_STATUSES: ReadonlySet<string> = new Set(["queued", "running"]);

/** Whether the run may still change: it is queued or has items running or waiting. */
export function isCloudRunActive(run: Pick<CloudCpRun, "status"> | undefined): boolean {
	return Boolean(run && ACTIVE_RUN_STATUSES.has(run.status));
}

/** How often a run group re-reads its run: closely while it goes, not at all once it is done. */
export const CLOUD_RUN_POLL_MS = 15_000;

export function cloudRunPollInterval(run: Pick<CloudCpRun, "status"> | undefined): number | false {
	return run === undefined || isCloudRunActive(run) ? CLOUD_RUN_POLL_MS : false;
}

/** Items that finished one way or another, and all of them. */
export function cloudRunProgress(run: Pick<CloudCpRun, "counts" | "items">): { done: number; total: number } {
	const { pending, running, succeeded, failed, canceled, skipped } = run.counts;
	const total = Math.max(run.items.length, pending + running + succeeded + failed + canceled + skipped);
	return { done: succeeded + failed + canceled + skipped, total };
}

/** Items Retry failed would queue again: failed ones and those that never started. */
export function cloudRunRetryableCount(run: Pick<CloudCpRun, "counts">): number {
	return run.counts.failed + run.counts.canceled + run.counts.skipped;
}

/**
 * Whether Retry failed applies: some item failed or never started. A run that
 * ran out of budget needs a larger budget, which only `ao run resume` sets.
 */
export function canRetryCloudRun(run: Pick<CloudCpRun, "counts" | "status">): boolean {
	return run.status !== "budget_exhausted" && cloudRunRetryableCount(run) > 0;
}

/** Whether Cancel applies: the run is still going. */
export function canCancelCloudRun(run: Pick<CloudCpRun, "status">): boolean {
	return isCloudRunActive(run);
}

/**
 * The one glyph a run group row shows: working while it goes, attention when
 * it ended with failures or out of budget, a quiet dot when it is done or not
 * read yet.
 */
export function cloudRunIndicator(run: Pick<CloudCpRun, "status"> | undefined): "working" | "attention" | "idle" {
	if (run === undefined) return "idle";
	if (isCloudRunActive(run)) return "working";
	return run.status === "completed" || run.status === "canceled" ? "idle" : "attention";
}
