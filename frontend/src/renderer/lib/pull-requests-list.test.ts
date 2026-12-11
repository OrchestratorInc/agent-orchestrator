import { describe, expect, it } from "vitest";
import type { PRState, PullRequestFacts } from "../types/workspace";
import { countPullRequestsByState, type PullRequestListRow } from "./pull-requests-list";

const row = (number: number, state: PRState): PullRequestListRow => {
	const pr: PullRequestFacts = {
		url: `https://github.com/o/r/pull/${number}`,
		number,
		state,
		ci: "passing",
		review: "none",
		mergeability: "mergeable",
		reviewComments: false,
		updatedAt: "2026-12-01T00:00:00Z",
	};
	return { key: pr.url, pr, repository: "o/r", title: `PR ${number}`, sessionId: "s1", projectId: "a", projectName: "Project a", otherSessions: 0 };
};

describe("countPullRequestsByState", () => {
	it("counts each state for the tabs", () => {
		const rows = [row(1, "open"), row(2, "open"), row(3, "draft"), row(4, "merged")];
		expect(countPullRequestsByState(rows)).toEqual({ open: 2, draft: 1, merged: 1, closed: 0 });
	});
});
