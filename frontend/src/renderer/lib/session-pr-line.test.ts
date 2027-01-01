// @vitest-environment node
import { describe, expect, it } from "vitest";

import type { PullRequestFacts } from "../types/workspace";
import { sessionPRLine } from "./session-pr-line";

const pr = (number: number, overrides: Partial<PullRequestFacts> = {}): PullRequestFacts => ({
	url: `https://github.com/acme/app/pull/${number}`,
	number,
	state: "open",
	ci: "passing",
	review: "review_required",
	mergeability: "blocked",
	reviewComments: false,
	updatedAt: "2026-12-01T00:00:00Z",
	...overrides,
});

describe("sessionPRLine", () => {
	it("says nothing without PRs", () => {
		expect(sessionPRLine([])).toBeUndefined();
	});

	it("names one open PR by what stands in its way", () => {
		expect(sessionPRLine([pr(7, { ci: "failing" })])).toEqual({ key: "shell.prLine.ciFailing", number: 7, total: 1 });
		expect(sessionPRLine([pr(7, { mergeability: "conflicting", ci: "failing" })])).toMatchObject({ key: "shell.prLine.conflicts" });
		expect(sessionPRLine([pr(7, { review: "changes_requested" })])).toMatchObject({ key: "shell.prLine.changesRequested" });
		expect(sessionPRLine([pr(7, { ci: "pending" })])).toMatchObject({ key: "shell.prLine.checksRunning" });
		expect(sessionPRLine([pr(7, { review: "approved", mergeability: "mergeable" })])).toMatchObject({ key: "shell.prLine.ready" });
		// Approved but still blocked (a required check or rule) is not ready to merge.
		expect(sessionPRLine([pr(7, { review: "approved" })])).toMatchObject({ key: "shell.prLine.inReview" });
		expect(sessionPRLine([pr(7)])).toMatchObject({ key: "shell.prLine.inReview" });
		expect(sessionPRLine([pr(7, { state: "draft" })])).toMatchObject({ key: "shell.prLine.draft" });
	});

	it("leads with the open PR that most needs someone and counts them all", () => {
		const line = sessionPRLine([pr(1, { state: "merged" }), pr(2), pr(3, { ci: "failing" })]);
		expect(line).toEqual({ key: "shell.prLine.ciFailing", number: 3, total: 3 });
	});

	it("says every PR merged once they all have", () => {
		expect(sessionPRLine([pr(1, { state: "merged" }), pr(2, { state: "merged" }), pr(3, { state: "merged" })])).toEqual({ key: "shell.prLine.allMerged", total: 3 });
	});

	it("names the newest finished PR when not all merged", () => {
		expect(sessionPRLine([pr(1, { state: "merged" }), pr(2, { state: "closed" })])).toEqual({ key: "shell.prLine.closed", number: 2, total: 2 });
		expect(sessionPRLine([pr(4, { state: "merged" })])).toEqual({ key: "shell.prLine.merged", number: 4, total: 1 });
	});
});
