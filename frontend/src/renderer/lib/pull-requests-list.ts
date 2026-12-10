import { prRepositoryFromUrl } from "../../../../packages/shared/review/review-comments";
import type { PRState, PullRequestFacts, WorkspaceSummary } from "../types/workspace";
import { prDisplayKey } from "./pr-display";

export type PullRequestListRow = {
	key: string;
	pr: PullRequestFacts;
	repository?: string;
	sessionId: string;
	sessionTitle: string;
	projectId: string;
	projectName: string;
	hostId?: string;
	otherSessions: number;
	sessionIds: string[];
};

export const PULL_REQUEST_STATES: readonly PRState[] = ["open", "draft", "merged", "closed"];

export function collectPullRequests(workspaces: readonly WorkspaceSummary[] | undefined): PullRequestListRow[] {
	const byKey = new Map<string, PullRequestListRow>();
	for (const workspace of workspaces ?? []) {
		for (const session of workspace.sessions) {
			if (session.botHome) continue;
			for (const pr of session.prs) {
				const key = pullRequestIdentity(pr);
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
					sessionIds: [session.id],
				};
				const seen = byKey.get(key);
				if (!seen) {
					byKey.set(key, row);
				} else if (activity(pr) > activity(seen.pr)) {
					byKey.set(key, { ...row, otherSessions: seen.otherSessions + 1, sessionIds: [...seen.sessionIds, session.id] });
				} else {
					seen.otherSessions += 1;
					seen.sessionIds.push(session.id);
				}
			}
		}
	}
	return [...byKey.values()].sort((a, b) => activity(b.pr) - activity(a.pr) || b.pr.number - a.pr.number);
}

export function countPullRequestsByState(rows: readonly PullRequestListRow[]): Record<PRState, number> {
	const counts: Record<PRState, number> = { open: 0, draft: 0, merged: 0, closed: 0 };
	for (const row of rows) counts[row.pr.state] += 1;
	return counts;
}

// prDisplayKey falls back to the bare number for URLs it cannot normalize, which collides across repositories.
function pullRequestIdentity(pr: PullRequestFacts): string {
	const key = prDisplayKey(pr);
	return key.startsWith("number:") && pr.url ? pr.url : key;
}

function activity(pr: PullRequestFacts): number {
	return Date.parse(pr.updatedAt) || 0;
}
