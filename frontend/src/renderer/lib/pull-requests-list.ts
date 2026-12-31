import { prRepositoryFromUrl } from "../../../../packages/shared/review/review-comments";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import type { PRState, PullRequestFacts, WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { prDisplayKey } from "./pr-display";

export type PullRequestListRow = {
	key: string;
	pr: PullRequestFacts;
	repository?: string;
	title: string;
	sessionId?: string;
	projectId?: string;
	projectName?: string;
	hostId?: string;
};

export const PULL_REQUEST_STATES: readonly PRState[] = ["open", "draft", "merged", "closed"];

export function collectPullRequests(workspaces: readonly WorkspaceSummary[] | undefined): PullRequestListRow[] {
	const byKey = new Map<string, PullRequestListRow>();
	for (const workspace of workspaces ?? []) {
		for (const session of workspace.sessions) {
			for (const pr of session.prs) {
				const key = pullRequestIdentity(pr);
				const seen = byKey.get(key);
				if (seen && activity(seen.pr) >= activity(pr)) continue;
				byKey.set(key, {
					key,
					pr,
					repository: prRepositoryFromUrl(pr.url),
					title: pr.title || session.title,
					sessionId: session.id,
					projectId: workspace.id,
					projectName: workspace.name,
					hostId: session.hostId ?? workspace.hostId,
				});
			}
		}
	}
	return sortRows([...byKey.values()]);
}

export function sessionPullRequestRows(session: WorkspaceSession, prs: readonly SessionPRSummary[]): PullRequestListRow[] {
	return sortRows(prs.map((summary) => {
		const pr: PullRequestFacts = {
			url: summary.url,
			number: summary.number,
			state: summary.state,
			ci: summary.ci.state,
			review: summary.review.decision,
			mergeability: summary.mergeability.state,
			reviewComments: summary.review.hasUnresolvedHumanComments,
			updatedAt: summary.updatedAt,
		};
		return {
			key: pullRequestIdentity(pr),
			pr,
			repository: prRepositoryFromUrl(pr.url),
			title: summary.title || session.title,
		};
	}));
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

function sortRows(rows: PullRequestListRow[]): PullRequestListRow[] {
	return rows.sort((a, b) => activity(b.pr) - activity(a.pr) || b.pr.number - a.pr.number);
}

function activity(pr: PullRequestFacts): number {
	return Date.parse(pr.updatedAt) || 0;
}
