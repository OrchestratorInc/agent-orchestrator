import { describe, expect, it } from "vitest";
import type { PRState, PullRequestFacts, WorkspaceSession, WorkspaceSummary } from "../types/workspace";
import { collectPullRequests, countPullRequestsByState } from "./pull-requests-list";

const pr = (number: number, state: PRState, updatedAt: string, repo = "o/r"): PullRequestFacts => ({
	url: `https://github.com/${repo}/pull/${number}`,
	number,
	state,
	ci: "passing",
	review: "none",
	mergeability: "mergeable",
	reviewComments: false,
	updatedAt,
});

const session = (id: string, prs: PullRequestFacts[], extra: Partial<WorkspaceSession> = {}) =>
	({ id, title: `Session ${id}`, prs, ...extra }) as WorkspaceSession;

const workspace = (id: string, sessions: WorkspaceSession[], extra: Partial<WorkspaceSummary> = {}) =>
	({ id, name: `Project ${id}`, path: "", sessions, ...extra }) as WorkspaceSummary;

describe("collectPullRequests", () => {
	it("lists every session's PRs across projects, newest activity first", () => {
		const rows = collectPullRequests([
			workspace("a", [session("s1", [pr(1, "open", "2026-12-01T00:00:00Z"), pr(2, "merged", "2026-12-03T00:00:00Z")])]),
			workspace("b", [session("s2", [pr(7, "draft", "2026-12-02T00:00:00Z", "o/other")])]),
		]);
		expect(rows.map((row) => [row.pr.number, row.sessionId, row.projectId, row.repository])).toEqual([
			[2, "s1", "a", "o/r"],
			[7, "s2", "b", "o/other"],
			[1, "s1", "a", "o/r"],
		]);
	});

	it("shows a PR two sessions list once, with the session that saw it most recently", () => {
		const rows = collectPullRequests([
			workspace("a", [
				session("author", [pr(5, "open", "2026-12-01T00:00:00Z")]),
				session("reviewer", [pr(5, "open", "2026-12-04T00:00:00Z")]),
			]),
		]);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ sessionId: "reviewer", otherSessions: 1 });
		expect([...rows[0].sessionIds].sort()).toEqual(["author", "reviewer"]);
	});

	it("keeps same-numbered PRs from different repositories apart", () => {
		const rows = collectPullRequests([
			workspace("a", [session("s1", [pr(3, "open", "2026-12-01T00:00:00Z", "o/one"), pr(3, "open", "2026-12-01T00:00:00Z", "o/two")])]),
		]);
		expect(rows.map((row) => row.repository).sort()).toEqual(["o/one", "o/two"]);
	});

	it("keeps same-numbered merge requests in nested GitLab groups apart", () => {
		const mr = (repo: string): PullRequestFacts => ({ ...pr(3, "open", "2026-12-01T00:00:00Z"), url: `https://gitlab.com/group/subgroup/${repo}/-/merge_requests/3` });
		const rows = collectPullRequests([
			workspace("a", [session("s1", [mr("one")]), session("s2", [mr("two")])]),
		]);
		expect(rows.map((row) => row.repository).sort()).toEqual(["group/subgroup/one", "group/subgroup/two"]);
		expect(rows.every((row) => row.otherSessions === 0)).toBe(true);
	});

	it("skips bot home sessions and carries a remote host", () => {
		const rows = collectPullRequests([
			workspace("a", [
				session("home", [pr(9, "open", "2026-12-01T00:00:00Z")], { botHome: true }),
				session("s1", [pr(4, "closed", "2026-12-01T00:00:00Z")]),
			], { hostId: "host-1" }),
		]);
		expect(rows.map((row) => [row.pr.number, row.hostId])).toEqual([[4, "host-1"]]);
	});

	it("returns nothing before the workspaces load", () => {
		expect(collectPullRequests(undefined)).toEqual([]);
	});
});

describe("countPullRequestsByState", () => {
	it("counts each state for the tabs", () => {
		const rows = collectPullRequests([
			workspace("a", [session("s1", [
				pr(1, "open", "2026-12-01T00:00:00Z"),
				pr(2, "open", "2026-12-01T00:00:00Z"),
				pr(3, "draft", "2026-12-01T00:00:00Z"),
				pr(4, "merged", "2026-12-01T00:00:00Z"),
			])]),
		]);
		expect(countPullRequestsByState(rows)).toEqual({ open: 2, draft: 1, merged: 1, closed: 0 });
	});
});
