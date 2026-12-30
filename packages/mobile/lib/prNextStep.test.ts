import { describe, expect, it } from "vitest";
import type { SessionPRSummary } from "./api";
import { mergeReadiness } from "./prMerge";
import { prNextStep } from "./prNextStep";

function pr(overrides: Partial<SessionPRSummary> = {}): SessionPRSummary {
	return {
		url: "https://github.com/o/r/pull/7", number: 7, title: "t", state: "open", repo: "o/r", author: "ana", headSha: "abc",
		sourceBranch: "feat/x", targetBranch: "main", additions: 1, deletions: 0, changedFiles: 1,
		ci: { state: "passing", failingChecks: [] },
		review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] },
		mergeability: { state: "mergeable", reasons: [] },
		...overrides,
	};
}

const step = (p: SessionPRSummary, over: Partial<{ replying: boolean; guest: boolean; cloud: boolean; merging: boolean }> = {}) =>
	prNextStep({ pr: p, readiness: mergeReadiness(p), replying: false, guest: false, cloud: false, merging: false, ...over });

describe("the PR's next step", () => {
	it("gives the bottom to the reply box first", () => {
		expect(step(pr(), { replying: true, guest: true })).toEqual({ kind: "reply" });
	});

	it("has a guest ask the owner to merge", () => {
		expect(step(pr(), { guest: true })).toEqual({ kind: "request" });
		expect(step(pr({ state: "merged" }), { guest: true })).toEqual({ kind: "merged" });
	});

	it("keeps the merge while it runs, until the PR is merged", () => {
		expect(step(pr(), { merging: true })).toEqual({ kind: "merge", queue: false, methodChoice: true });
		expect(step(pr({ mergeQueueRequired: true }), { merging: true })).toEqual({ kind: "merge", queue: true, methodChoice: false });
		// A read that lands mid-merge, its mergeability being worked out again, doesn't take the bar away.
		expect(step(pr({ mergeability: { state: "unknown", reasons: [] } }), { merging: true })).toMatchObject({ kind: "merge" });
		expect(step(pr({ state: "merged" }))).toEqual({ kind: "merged" });
		expect(step(pr({ state: "merged" }), { merging: true })).toEqual({ kind: "merged" });
	});

	it("marks a draft ready and reopens a closed PR", () => {
		expect(step(pr({ state: "draft" }))).toEqual({ kind: "state", action: "ready" });
		expect(step(pr({ state: "closed" }))).toEqual({ kind: "state", action: "reopen" });
	});

	it("leaves state changes to GitHub on Cloud", () => {
		expect(step(pr({ state: "draft" }), { cloud: true })).toEqual({ kind: "none" });
		expect(step(pr({ state: "closed" }), { cloud: true })).toEqual({ kind: "none" });
	});

	it("shows a queued PR's place, removable from a machine", () => {
		expect(step(pr({ mergeQueue: { state: "queued", position: 2 } }))).toEqual({ kind: "queued", label: "Queued · #2", canRemove: true });
		expect(step(pr({ mergeQueue: { state: "queued", position: 2 } }), { cloud: true })).toEqual({ kind: "queued", label: "Queued · #2", canRemove: false });
	});

	it("merges a ready PR with a method choice, or adds it to the queue a repo requires", () => {
		expect(step(pr())).toEqual({ kind: "merge", queue: false, methodChoice: true });
		expect(step(pr({ mergeQueueRequired: true }))).toEqual({ kind: "merge", queue: true, methodChoice: false });
		expect(step(pr(), { cloud: true })).toEqual({ kind: "merge", queue: false, methodChoice: false });
	});

	it("says why a PR that can't merge is blocked", () => {
		expect(step(pr({ ci: { state: "failing", failingChecks: [] } }))).toEqual({ kind: "blocked", label: "Checks failing", reason: "Merging opens once the failing checks pass." });
	});
});
