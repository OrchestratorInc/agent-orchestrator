import { describe, expect, it } from "vitest";
import {
	checkKeys,
	listedChecks,
	noChecksSettlesAt,
	prBlockReason,
	prCanMerge,
	prChecksUrl,
	prHasNoChecks,
	prMergeQueueEntry,
	prReviewers,
	prSummaryBlockReason,
	sortedChecks,
	type PRCheck,
} from "../../shared/pr/pr-readiness";
import type { SessionPRSummary } from "./api";

function fact(overrides: Partial<SessionPRSummary> = {}): SessionPRSummary {
	return {
		url: "https://github.com/o/r/pull/7",
		number: 7,
		title: "Add a thing",
		state: "open",
		repo: "o/r",
		author: "me",
		headSha: "abc",
		sourceBranch: "feat/x",
		targetBranch: "main",
		additions: 1,
		deletions: 0,
		changedFiles: 1,
		ci: { state: "passing", failingChecks: [] },
		review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] },
		mergeability: { state: "mergeable", reasons: [] },
		updatedAt: "2026-12-16T10:00:00Z",
		...overrides,
	};
}

const passed: PRCheck = { name: "lint", status: "passed", url: "https://ci/lint" };
const failed: PRCheck = { name: "build", status: "failed", url: "https://ci/build" };

describe("shared PR readiness", () => {
	it("orders block reasons like desktop", () => {
		expect(prBlockReason({ state: "draft", ci: "failing", mergeability: "conflicting", review: "none" })).toBe("draft");
		expect(prBlockReason({ state: "open", ci: "failing", mergeability: "conflicting", review: "none" })).toBe("conflict");
		expect(prBlockReason({ state: "open", ci: "failing", mergeability: "mergeable", review: "changes_requested" })).toBe("checks");
		expect(prBlockReason({ state: "open", ci: "passing", mergeability: "unknown", review: "none" })).toBe("checking");
		expect(prBlockReason({ state: "open", ci: "passing", mergeability: "mergeable", review: "review_required" })).toBe("review");
		expect(prBlockReason({ state: "open", ci: "passing", mergeability: "mergeable", review: "approved", threads: true })).toBe("threads");
		expect(prBlockReason({ state: "open", ci: "passing", mergeability: "mergeable", review: "approved" })).toBeUndefined();
	});

	it("cancelled run blocks as cancelled", () => {
		const pr = fact({ ci: { state: "unknown", failingChecks: [{ name: "build", status: "cancelled" }] } });
		expect(prSummaryBlockReason(pr)).toBe("cancelled");
	});

	it("prHasNoChecks settles after two minutes", () => {
		const pr = fact({ ci: { state: "unknown", checks: [], failingChecks: [] }, detailsObservedAt: "2026-12-16T10:00:00Z", updatedAt: "2026-12-16T10:00:00Z" });
		const t0 = Date.parse("2026-12-16T10:00:00Z");
		expect(noChecksSettlesAt(pr)).toBe(t0 + 120_000);
		expect(prHasNoChecks(pr, t0 + 119_999)).toBe(false);
		expect(prHasNoChecks(pr, t0 + 120_000)).toBe(true);
		expect(prSummaryBlockReason(pr, t0)).toBe("checking");
		expect(prSummaryBlockReason(pr, t0 + 120_000)).toBeUndefined();
		expect(prCanMerge(pr, { noChecks: true })).toBe(true);
		expect(prCanMerge(pr)).toBe(false);
	});

	it("a PR without details never counts as having no checks", () => {
		expect(noChecksSettlesAt(fact({ ci: { state: "unknown", failingChecks: [] } }))).toBeUndefined();
	});

	it("a queued PR cannot merge again", () => {
		expect(prCanMerge(fact({ mergeQueue: { state: "queued", position: 2 } }))).toBe(false);
		expect(prMergeQueueEntry(fact({ mergeQueue: { state: "queued", position: 2 } }))).toEqual({ state: "queued", position: 2 });
		expect(prMergeQueueEntry(fact({ state: "closed", mergeQueue: { state: "queued", position: 2 } }))).toBeUndefined();
	});

	it("lists reviewers with pending last and the author skipped", () => {
		const review = (reviewerId: string, verdict: "none" | "approved" | "changes_requested", submittedAt: string) => ({ reviewerId, verdict, submittedAt, autoInjectReview: false });
		const pr = fact({
			review: {
				decision: "changes_requested",
				hasUnresolvedHumanComments: false,
				unresolvedBy: [],
				reviews: [
					review("ana", "approved", "2026-12-16T10:02:00Z"),
					review("me", "none", "2026-12-16T10:00:00Z"),
					review("ana", "none", "2026-12-16T10:01:00Z"),
					review("bo", "changes_requested", "2026-12-16T10:03:00Z"),
					review("ana", "none", "2026-12-16T10:04:00Z"),
				],
			},
			requestedReviewers: [{ login: "cy" }],
		});
		expect(prReviewers(pr).map((r) => [r.login, r.status])).toEqual([["ana", "approved"], ["bo", "changes_requested"], ["cy", "pending"]]);
	});

	it("lists every check when the list is complete, else the failing ones", () => {
		expect(listedChecks(fact({ ci: { state: "failing", checks: [passed, failed], failingChecks: [failed] } }))).toEqual({ checks: [passed, failed], complete: true });
		expect(listedChecks(fact({ ci: { state: "failing", failingChecks: [failed] } }))).toEqual({ checks: [failed], complete: false });
		expect(listedChecks(fact({ ci: { state: "passing", failingChecks: [] } }))).toEqual({ checks: [], complete: true });
	});

	it("reads an unfamiliar failing status as failed", () => {
		expect(listedChecks(fact({ ci: { state: "failing", failingChecks: [{ name: "x", status: "FAILURE" }] } })).checks).toEqual([{ name: "x", status: "failed", url: undefined }]);
	});

	it("sorts failures first, then running, then the settled rest", () => {
		const running: PRCheck = { name: "test", status: "in_progress" };
		const skipped: PRCheck = { name: "docs", status: "skipped" };
		expect(sortedChecks([skipped, passed, running, failed]).map((c) => c.name)).toEqual(["build", "test", "lint", "docs"]);
	});

	it("keys repeated checks apart", () => {
		expect(checkKeys([passed, passed, failed])).toEqual(["lint\u0000https://ci/lint", "lint\u0000https://ci/lint\u00001", "build\u0000https://ci/build"]);
	});

	it("builds the provider checks page", () => {
		expect(prChecksUrl(fact({ url: "https://github.com/o/r/pull/7" }))).toBe("https://github.com/o/r/pull/7/checks");
		expect(prChecksUrl(fact({ url: "https://github.com/o/r/pull/7/files" }))).toBe("https://github.com/o/r/pull/7/checks");
		expect(prChecksUrl(fact({ url: "https://gitlab.com/o/r/-/merge_requests/7" }))).toBeUndefined();
	});
});
