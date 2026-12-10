import { prRepositoryFromUrl } from "../../../../packages/shared/review/review-comments";
import type { PRState, PullRequestFacts, WorkspaceSummary } from "../types/workspace";
import { prDisplayKey } from "./pr-display";

/** One pull request on the Pull requests page, with the session that owns it. */
export type PullRequestListRow = {
	key: string;
	pr: PullRequestFacts;
	/** "owner/repo" from the PR's URL, when its URL has the usual shape. */
	repository?: string;
	sessionId: string;
	sessionTitle: string;
	projectId: string;
	projectName: string;
	hostId?: string;
	/** Other sessions that list the same PR (a reviewer, a takeover). */
	otherSessions: number;
};

export const PULL_REQUEST_STATES: readonly PRState[] = ["open", "draft", "merged", "closed"];

/**
 * Every pull request the listed sessions own, once each: a PR two sessions
 * list (its author and a reviewer) is one row, shown with the session that saw
 * it most recently. Bot home sessions are chats, not work, and are skipped.
 * Newest activity first.
 */
export function collectPullRequests(workspaces: readonly WorkspaceSummary[] | undefined): PullRequestListRow[] {
	const byKey = new Map<string, PullRequestListRow>();
	for (const workspace of workspaces ?? []) {
		for (const session of workspace.sessions) {
			if (session.botHome) continue;
			for (const pr of session.prs) {
				const key = prDisplayKey(pr);
				const row: PullRequestListRow = {
					key,
					pr,
					repository: prRepositoryFromUrl(pr.url),
					sessionId: session.id,
					sessionTitle: session.title,
					projectId: workspace.id,
					projectName: workspace.name,
					hostId: session.hostId ?? workspace.hostId,
					otherSessions: 0,
				};
				const seen = byKey.get(key);
				if (!seen) {
					byKey.set(key, row);
				} else if (activity(pr) > activity(seen.pr)) {
					byKey.set(key, { ...row, otherSessions: seen.otherSessions + 1 });
				} else {
					seen.otherSessions += 1;
				}
			}
		}
	}
	return [...byKey.values()].sort((a, b) => activity(b.pr) - activity(a.pr) || b.pr.number - a.pr.number);
}

/** How many rows each state has, for the tab counts. */
export function countPullRequestsByState(rows: readonly PullRequestListRow[]): Record<PRState, number> {
	const counts: Record<PRState, number> = { open: 0, draft: 0, merged: 0, closed: 0 };
	for (const row of rows) counts[row.pr.state] += 1;
	return counts;
}

function activity(pr: PullRequestFacts): number {
	return Date.parse(pr.updatedAt) || 0;
}
