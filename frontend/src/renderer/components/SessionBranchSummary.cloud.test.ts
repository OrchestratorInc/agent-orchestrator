import { describe, expect, it } from "vitest";
import type { CloudCpWorkspaceReviewResponse } from "../lib/cloud-cp";
import { cloudBranchState, gitActionPlan } from "./SessionBranchSummary";

function review(overrides: Partial<CloudCpWorkspaceReviewResponse> = {}): CloudCpWorkspaceReviewResponse {
	const file = { path: "a.ts", status: "modified" as const, additions: 3, deletions: 1, size: 10, binary: false, editable: true, fileFingerprint: "f" };
	return {
		workspaceVersion: "v1",
		compareBaseRef: "origin/main",
		compareMode: "base",
		files: [file],
		truncated: false,
		sections: { staged: [], unstaged: [], untracked: [], committed: [file] },
		commits: [
			{ sha: "c2", subject: "second", author: "ada", timestamp: "2026-12-04T10:00:00Z", files: [file] },
			{ sha: "c1", subject: "first", author: "ada", timestamp: "2026-12-04T09:00:00Z", files: [file] },
		],
		summary: { files: 1, additions: 3, deletions: 1 },
		...overrides,
	};
}

describe("a Cloud branch's commit and push facts", () => {
	it("counts the commits since the base and how many the tracked branch lacks", () => {
		expect(cloudBranchState(review({ ahead: 1, behind: 0 }), true, "feat/x")).toEqual({
			commits: 2, unpushed: 1, behind: 0, conflicts: false, remoteBranch: "origin/feat/x", head: "c2",
		});
	});

	it("says the commits are not pushed while the branch tracks nothing and has no open PR", () => {
		const state = cloudBranchState(review(), false, "feat/x");
		expect(state).toMatchObject({ commits: 2, unpushed: 2 });
		expect(state?.remoteBranch).toBeUndefined();
	});

	it("takes the open PR's word that the branch is pushed when the worker doesn't say", () => {
		expect(cloudBranchState(review(), true, "feat/x")).toMatchObject({ unpushed: 0, remoteBranch: "origin/feat/x" });
	});

	it("counts the tracked branch's commits the checkout lacks, and offers to sync them rather than push", () => {
		const branch = cloudBranchState(review({ ahead: 1, behind: 2 }), true, "feat/x");
		expect(branch).toMatchObject({ unpushed: 1, remoteAhead: 2, remoteBranch: "origin/feat/x" });
		const facts = { loaded: true, uncommitted: [], committed: [], branch, base: "main" };
		expect(gitActionPlan(facts, 7)?.primary).toBe("syncRemote");
		expect(gitActionPlan(facts, 7)?.primary).not.toBe("push");
	});

	it("is unknown until the worker's review answers", () => {
		expect(cloudBranchState(undefined, true)).toBeUndefined();
	});

	it("offers the same git step a local branch would: Push to the open PR", () => {
		const facts = { loaded: true, uncommitted: [], committed: [], branch: cloudBranchState(review({ ahead: 2 }), true, "feat/x"), base: "main" };
		expect(gitActionPlan(facts, 7)).toEqual({ primary: "push", menu: [] });
		const pushed = { ...facts, branch: cloudBranchState(review({ ahead: 0 }), true, "feat/x") };
		expect(gitActionPlan(pushed, 7)).toBeNull();
	});
});
