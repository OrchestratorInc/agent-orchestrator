// @vitest-environment node
import { describe, expect, it } from "vitest";
import { listedChecks } from "../../../../packages/shared/pr/pr-readiness";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import type { PullRequestFacts, SessionBranchState, WorkspaceSession } from "../types/workspace";
import {
	readinessSignals,
	samePRUrl,
	noPRDetails,
	prBrowserUrl,
	prCanMerge,
	prCardPresentation,
	prChecksTally,
	prCommitCount,
	prCheckedOut,
	prDetailsStatus,
	prDetailsStatusMessage,
	prDiffSummary,
	prAwaitingChecks,
	prHasNoChecks,
	prMergeRoute,
	prMergeQueueDetail,
	prMergeQueueEntry,
	noChecksSettlesAt,
	PR_NO_CHECKS_SETTLE_MS,
	prSummaryBlockReason,
	prThreadDiffUrl,
	prStatusRows,
	prSummaryParts,
	sessionBranchPR,
	sessionPRDisplaySummaries,
	prDisplayTitle,
	prChecksBreakdownLabel,
	prQuickStatus,
} from "./pr-display";

const summary = (overrides: Partial<SessionPRSummary> = {}): SessionPRSummary => ({
	...noPRDetails(),
	url: "https://github.com/acme/repo/pull/7",
	htmlUrl: "https://github.com/acme/repo/pull/7",
	number: 7,
	title: "Fix dashboard",
	state: "open",
	provider: "github",
	repo: "acme/repo",
	author: "ada",
	sourceBranch: "fix/dashboard",
	targetBranch: "main",
	headSha: "abc123",
	additions: 10,
	deletions: 3,
	changedFiles: 2,
	ci: { autoInjectCI: true, state: "passing", failingChecks: [], checks: [] },
	review: { decision: "approved", hasUnresolvedHumanComments: false, unresolvedBy: [] },
	mergeability: { state: "mergeable", reasons: [], prUrl: "https://github.com/acme/repo/pull/7" },
	updatedAt: "2026-06-15T00:00:00Z",
	observedAt: "2026-06-15T00:00:00Z",
	ciObservedAt: "2026-06-15T00:00:00Z",
	reviewObservedAt: "2026-06-15T00:00:00Z",
	...overrides,
});

const session = (prs: WorkspaceSession["prs"]): WorkspaceSession => ({
	id: "sess-1",
	workspaceId: "ws-1",
	workspaceName: "repo",
	title: "Fix timing",
	provider: "codex",
	branch: "feat/timing",
	status: "review_pending",
	updatedAt: "2026-06-15T12:00:00Z",
	prs,
});

function sessionWith(overrides: Partial<WorkspaceSession> = {}): WorkspaceSession {
	return {
		id: "sess-1",
		workspaceId: "ws-1",
		workspaceName: "my-app",
		title: "fix-bug",
		provider: "claude-code",
		branch: "feat/x",
		status: "working",
		updatedAt: "2026-01-01T00:00:00Z",
		prs: [],
		...overrides,
	};
}

describe("sessionPRDisplaySummaries", () => {
	it("updates the failed check even when CI is still failing, without discarding a newer check observation", () => {
		const failed = { name: "test", status: "failed" as const, conclusion: "failure" };
		const updatedAt = "2026-06-15T12:00:00Z";
		const passed = { name: "build", status: "passed" as const };
		const checks = [passed, failed, { name: "lint", status: "queued" as const }];
		const pr = summary({ ci: { ...summary().ci, state: "failing", checks, failingChecks: [failed] } });
		const failingChecks = [{ ...failed, name: "lint" }];
		const worker = session([{ url: pr.url, number: pr.number, updatedAt, state: "closed", ci: "failing", failingChecks, review: "none", reviewComments: false, mergeability: "unknown" }]);
		const displayed = sessionPRDisplaySummaries(worker, [pr])[0];
		expect(displayed).toMatchObject({ state: "closed", ci: { failingChecks }, ciObservedAt: updatedAt });
		expect(listedChecks(displayed).checks).toEqual([...failingChecks, passed]);
		expect(prChecksTally(displayed)?.counts).toMatchObject([{ state: "failed", count: 1 }]);
		const newer = { ...pr, ciObservedAt: "2026-06-15T13:00:00Z" };
		expect(sessionPRDisplaySummaries(worker, [newer])[0].ci.failingChecks).toEqual([failed]);
	});

	it("keeps GitHub PR #7 and GitLab MR #7 distinct in the same session", () => {
		// Both providers have a PR/MR numbered 7. Keying by number alone collapses
		// them into one summary (the second wins), hiding the other. Keying by the
		// canonical web URL keeps both visible.
		const githubPR: PullRequestFacts = {
			url: "https://github.com/acme/repo/pull/7",
			number: 7,
			state: "open",
			ci: "passing",
			review: "approved",
			mergeability: "mergeable",
			reviewComments: false,
			updatedAt: "2026-06-15T00:00:00Z",
		};
		const gitlabMR: PullRequestFacts = {
			url: "https://gitlab.com/acme/repo/-/merge_requests/7",
			number: 7,
			state: "open",
			ci: "passing",
			review: "approved",
			mergeability: "mergeable",
			reviewComments: false,
			updatedAt: "2026-06-15T00:00:00Z",
		};
		const session = sessionWith({ prs: [githubPR, gitlabMR] });
		const githubSummary = summary({
			url: "https://github.com/acme/repo/pull/7",
			htmlUrl: "https://github.com/acme/repo/pull/7",
			number: 7,
			provider: "github",
			repo: "acme/repo",
			mergeability: {
				state: "mergeable",
				reasons: [],
				prUrl: "https://github.com/acme/repo/pull/7",
			},
		});
		const gitlabSummary = summary({
			url: "https://gitlab.com/acme/repo/-/merge_requests/7",
			htmlUrl: "https://gitlab.com/acme/repo/-/merge_requests/7",
			number: 7,
			provider: "gitlab",
			repo: "acme/repo",
			mergeability: {
				state: "mergeable",
				reasons: [],
				prUrl: "https://gitlab.com/acme/repo/-/merge_requests/7",
			},
		});

		const result = sessionPRDisplaySummaries(session, [githubSummary, gitlabSummary]);

		// Both summaries appear — not deduped to one.
		expect(result).toHaveLength(2);
		const urls = result.map((r) => r.url).sort();
		expect(urls).toEqual(["https://github.com/acme/repo/pull/7", "https://gitlab.com/acme/repo/-/merge_requests/7"]);
		// Each retains its own provider/repo, no summary is hidden.
		const github = result.find((r) => r.url === "https://github.com/acme/repo/pull/7");
		const gitlab = result.find((r) => r.url === "https://gitlab.com/acme/repo/-/merge_requests/7");
		expect(github?.provider).toBe("github");
		expect(gitlab?.provider).toBe("gitlab");
	});

	it("keeps same-numbered merge requests from nested GitLab groups apart", () => {
		const mr = (repo: string): PullRequestFacts => ({
			url: `https://gitlab.com/group/sub/${repo}/-/merge_requests/3`,
			number: 3,
			state: "open",
			ci: "passing",
			review: "none",
			mergeability: "mergeable",
			reviewComments: false,
			updatedAt: "2026-06-15T00:00:00Z",
		});
		const result = sessionPRDisplaySummaries(sessionWith({ prs: [mr("one"), mr("two")] }));
		expect(result.map((r) => r.url).sort()).toEqual([
			"https://gitlab.com/group/sub/one/-/merge_requests/3",
			"https://gitlab.com/group/sub/two/-/merge_requests/3",
		]);
	});

	it("does not drop summaries whose url is empty, falling back to number:${number}", () => {
		// Two facts with empty urls and distinct numbers must both surface. The
		// fallback key `number:${number}` keeps them distinct within one provider
		// even when the canonical URL is not yet populated.
		const session = sessionWith({
			prs: [
				{
					url: "",
					number: 7,
					state: "open",
					ci: "passing",
					review: "approved",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-06-15T00:00:00Z",
				},
				{
					url: "",
					number: 8,
					state: "open",
					ci: "passing",
					review: "approved",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-06-15T00:00:00Z",
				},
			],
		});
		const summaries: SessionPRSummary[] = [
			summary({
				url: "",
				htmlUrl: undefined,
				number: 7,
			}),
			summary({
				url: "",
				htmlUrl: undefined,
				number: 8,
			}),
		];

		const result = sessionPRDisplaySummaries(session, summaries);

		expect(result.map((r) => r.number).sort((a, b) => a - b)).toEqual([7, 8]);
	});
});

describe("prCommitCount", () => {
	const details = { detailsObservedAt: "2026-06-15T00:00:00Z" };
	it("is the provider's count once the PR's details are read", () => {
		expect(prCommitCount({ commitCount: 3, ...details })).toBe(3);
		expect(prCommitCount({ commitCount: 1, ...details })).toBe(1);
	});
	it("is unknown until the details are read, whatever the summary's default says", () => {
		expect(prCommitCount({ commitCount: 0, detailsObservedAt: undefined })).toBeUndefined();
		expect(prCommitCount({ commitCount: 5, detailsObservedAt: null })).toBeUndefined();
		expect(prCommitCount({ commitCount: 5, detailsObservedAt: "" })).toBeUndefined();
		expect(prCommitCount({ ...noPRDetails(), detailsObservedAt: undefined })).toBeUndefined();
	});
	it("is unknown rather than zero or nonsense: a PR always has a commit", () => {
		expect(prCommitCount({ commitCount: 0, ...details })).toBeUndefined();
		expect(prCommitCount({ commitCount: -2, ...details })).toBeUndefined();
		expect(prCommitCount({ commitCount: Number.NaN, ...details })).toBeUndefined();
	});
});

describe("sessionBranchPR", () => {
	const quickNav = summary({ number: 4, sourceBranch: "ao/quick-nav", headSha: "5b20471" });
	const faq = summary({ number: 5, state: "draft", sourceBranch: "ao/faq-questions", headSha: "614aaa3" });
	const branch = (state: Partial<NonNullable<WorkspaceSession["branchState"]>>) =>
		sessionWith({ branchState: { commits: 3, unpushed: 0, behind: 0, ...state } });

	it("picks the PR whose branch is checked out, not the first open one", () => {
		expect(sessionBranchPR(branch({ remoteBranch: "origin/ao/faq-questions", head: "614aaa3" }), [quickNav, faq])?.number).toBe(5);
	});

	it("keeps the PR while local commits are not pushed yet", () => {
		expect(sessionBranchPR(branch({ remoteBranch: "origin/ao/faq-questions", head: "new0001", unpushed: 1 }), [quickNav, faq])?.number).toBe(5);
	});

	it("matches the tip commit when the branch has no upstream", () => {
		expect(sessionBranchPR(branch({ head: "614aaa3" }), [quickNav, faq])?.number).toBe(5);
	});

	it("finds none when the checked-out branch has no open PR", () => {
		expect(sessionBranchPR(branch({ remoteBranch: "origin/ao/other", head: "fff0001" }), [quickNav, faq])).toBeUndefined();
		expect(sessionBranchPR(branch({ remoteBranch: "origin/ao/faq-questions" }), [quickNav, { ...faq, state: "merged" }])).toBeUndefined();
	});

	it("does not match an open PR sharing the tip commit when the checked-out branch is different", () => {
		// A new branch created at the head of an open PR shares its tip SHA before new commits.
		// If branch identity is observed, it must not fall back to SHA and match the original PR.
		expect(
			sessionBranchPR(
				branch({ branch: "ao/stacked-fix", head: "614aaa3", unpushed: 0 }),
				[quickNav, faq],
			),
		).toBeUndefined();
	});

	it("matches the open PR when the observed branch name matches even if unpushed", () => {
		expect(
			sessionBranchPR(
				branch({ branch: "ao/faq-questions", head: "new0001", unpushed: 1 }),
				[quickNav, faq],
			)?.number,
		).toBe(5);
	});

	it("does not name-match a placeholder PR summary in the stacked-branch case", () => {
		// When provider details have not loaded, sessionPRFactToSummary sets sourceBranch
		// to session.branch and leaves headSha empty. The matcher must not attach that
		// placeholder to the checkout even when the names coincide, or it would point at
		// another branch's open PR until provider details load.
		const sess = sessionWith({
			branch: "ao/main-feature",
			branchState: { branch: "ao/main-feature", commits: 1, unpushed: 0, behind: 0 },
			prs: [
				{
					url: "https://github.com/acme/repo/pull/12",
					number: 12,
					state: "open",
					ci: "passing",
					review: "approved",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-06-15T00:00:00Z",
				},
			],
		});
		const fallbackSummaries = sessionPRDisplaySummaries(sess, []);
		expect(fallbackSummaries[0]?.sourceBranch).toBe("ao/main-feature");
		expect(fallbackSummaries[0]?.headSha).toBe("");
		expect(sessionBranchPR(sess, fallbackSummaries)).toBeUndefined();

		// Once provider details load with the real source branch ("ao/stacked-fix"),
		// the matcher still does not attach the PR to the current checkout.
		const enriched = [summary({ number: 12, sourceBranch: "ao/stacked-fix", headSha: "abc1234" })];
		expect(sessionBranchPR(sess, enriched)).toBeUndefined();
	});

	it("falls back to the first open PR before the daemon reports the branch", () => {
		expect(sessionBranchPR(sessionWith(), [quickNav, faq])?.number).toBe(4);
	});
});

describe("prStatusRows", () => {
	it("shows unavailable checks without a loading indicator when cloud cannot read CI", () => {
		const pr = summary({ ci: { autoInjectCI: true, state: "unknown", failingChecks: [], checks: [] }, mergeability: {
			state: "mergeable", reasons: ["github_checks_unavailable"], prUrl: "https://github.com/acme/repo/pull/7",
		} });
		const card = prCardPresentation(pr);
		expect(card.statusRows?.find((row) => row.key === "ci")).toMatchObject({ label: "Checks unavailable", breathe: false });
		expect(card.readiness?.label).toBe("Status unavailable");
		expect(card.readiness?.detail).toContain("Checks and Commit statuses read access");
	});
	it("shows a run cancelled with no replacement as settled, not loading", () => {
		const pr = summary({ ci: { autoInjectCI: true, checks: [], state: "unknown", failingChecks: [
			{ name: "lint", status: "cancelled", conclusion: "cancelled" },
		] } });
		const card = prCardPresentation(pr);
		expect(card.statusRows?.find((row) => row.key === "ci")).toMatchObject({ label: "Checks cancelled", breathe: false });
		expect(card.readiness?.label).toBe("Checks cancelled");
		expect(prStatusRows(pr).find((row) => row.key === "ci")?.value).toBe("Checks cancelled");
	});
	it("shows lost GitHub App access instead of checking merge status", () => {
		const pr = summary({ mergeability: {
			state: "unknown", reasons: ["github_access_lost"], prUrl: "https://github.com/acme/repo/pull/7",
		} });
		const merge = prStatusRows(pr).find((row) => row.key === "merge");
		expect(merge?.value).toBe("Status unavailable");
		expect(prCardPresentation(pr).readiness?.detail).toBe("GitHub access to this repository is unavailable, so merge readiness cannot be checked.");
	});

	it("formats the three PR states without exposing raw unknown", () => {
		const rows = prStatusRows(
			summary({
				ci: { autoInjectCI: true, state: "unknown", failingChecks: [], checks: [] },
				review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] },
				mergeability: { state: "unknown", reasons: [], prUrl: "https://github.com/acme/repo/pull/7" },
			}),
		);

		expect(rows.map((row) => `${row.label}:${row.value}`)).toEqual(["CI:Checking", "Merge:Checking", "Review:None"]);
	});

	it("includes minimal diff detail on the merge row", () => {
		const rows = prStatusRows(summary({ changedFiles: 4, additions: 25, deletions: 2 }));
		expect(rows.find((row) => row.key === "merge")?.detail).toBe("4 files");
	});
});

describe("prDiffSummary", () => {
	it("formats file and line delta metadata", () => {
		expect(prDiffSummary(summary({ changedFiles: 6, additions: 42, deletions: 8 }))).toBe("6 files · +42 -8");
	});

	it("omits the diff label when no diff metadata is available", () => {
		expect(prDiffSummary(summary({ changedFiles: 0, additions: 0, deletions: 0 }))).toBeUndefined();
	});
});

describe("prCardPresentation", () => {
	it("renders when the provider returns null merge reasons", () => {
		const malformed = summary({
			mergeability: { state: "blocked", reasons: null, prUrl: "https://github.com/acme/repo/pull/7" } as unknown as SessionPRSummary["mergeability"],
		});

		expect(() => prCardPresentation(malformed)).not.toThrow();
	});

	const priorityCases: Array<[string, Partial<SessionPRSummary>, string]> = [
		["conflict + passing + approval", { mergeability: { state: "conflicting", reasons: [], prUrl: "" } }, "Not mergeable yet"],
		["clean + passing + approval", { mergeability: { state: "mergeable", reasons: [], prUrl: "" } }, "Mergeable"],
		["clean + failing + approval", { ci: { autoInjectCI: true, state: "failing", failingChecks: [], checks: [] }, mergeability: { state: "mergeable", reasons: [], prUrl: "" } }, "Not mergeable yet"],
	];
	it.each(priorityCases)("renders the priority stack for %s", (_name, overrides, readiness) => {
		const presentation = prCardPresentation(summary(overrides));
		expect(presentation.statusRows?.map((status) => status.label)).toEqual(
			readiness === "Mergeable" ? ["Checks passing", "Review status"] : overrides.mergeability?.state === "conflicting" ? ["Merge conflict", "Checks passing", "Review status"] : ["Checks failing", "Review status"],
		);
		expect(presentation.readiness?.label).toBe(readiness);
	});

	it("shows a required review once instead of repeating it as a merge blocker", () => {
		const presentation = prCardPresentation(
			summary({
				review: { decision: "review_required", hasUnresolvedHumanComments: false, unresolvedBy: [] },
				mergeability: {
					state: "blocked",
					reasons: ["review_required"],
					prUrl: "https://github.com/acme/repo/pull/7",
				},
			}),
		);

		expect(presentation.primary).toMatchObject({
			key: "review",
			label: "Review required",
			detail: "Merge blocked until a required review is submitted.",
			tone: "review",
		});
		expect(presentation.supporting.map((status) => status.label)).toEqual(["Checks passing"]);
	});

	it("treats a PR that needs no review as mergeable", () => {
		const presentation = prCardPresentation(
			summary({ review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] } }),
		);

		expect(presentation.readiness).toMatchObject({
			label: "Mergeable",
			detail: "No merge conflict, checks are passing, and the review requirement is satisfied.",
			tone: "success",
		});
		expect(presentation.statusRows?.find((status) => status.key === "review")?.detail).toBe("No review required");
	});

	it("names unresolved comments on a PR that needs no review, which its warning stands for", () => {
		const presentation = prCardPresentation(
			summary({ review: { decision: "none", hasUnresolvedHumanComments: true, unresolvedBy: [] } }),
		);

		expect(presentation.statusRows?.find((status) => status.key === "review")).toMatchObject({
			detail: "Unresolved review comments",
			tone: "warning",
		});
	});

	it.each(["review_required", "changes_requested"] as const)("does not call a %s PR mergeable", (decision) => {
		const presentation = prCardPresentation(
			summary({ review: { decision, hasUnresolvedHumanComments: false, unresolvedBy: [] } }),
		);

		expect(presentation.readiness?.label).toBe("Not mergeable yet");
	});

	it.each([
		["review_required", "A required review must be completed before this PR can merge."],
		["approved", "The review requirement is satisfied, but failing checks still block this PR."],
	] as const)("only says the review is satisfied on a failing %s PR when it is", (decision, detail) => {
		const presentation = prCardPresentation(
			summary({
				ci: { autoInjectCI: true, checks: [], state: "failing", failingChecks: [] },
				review: { decision, hasUnresolvedHumanComments: false, unresolvedBy: [] },
			}),
		);

		expect(presentation.readiness).toMatchObject({ label: "Not mergeable yet", detail });
	});

	it.each(["blocked", "unstable"] as const)("does not call a %s PR mergeable", (state) => {
		const presentation = prCardPresentation(
			summary({ mergeability: { state, reasons: [], prUrl: "https://github.com/acme/repo/pull/7" } }),
		);

		expect(presentation.readiness).toMatchObject({
			label: "Not mergeable yet",
			detail: "GitHub currently reports this pull request can't be merged.",
		});
	});

	it.each(["approved", "none"] as const)("does not call a %s PR with unresolved review comments mergeable", (decision) => {
		const presentation = prCardPresentation(
			summary({ review: { decision, hasUnresolvedHumanComments: true, unresolvedBy: [] } }),
		);

		expect(presentation.readiness).toMatchObject({
			label: "Not mergeable yet",
			detail: "Unresolved review comments must be resolved before this PR can merge.",
		});
	});

	it("keeps the verdict only when no readiness row explains it", () => {
		const explained = (overrides: Parameters<typeof summary>[0]) => prCardPresentation(summary(overrides)).readinessExplained;

		expect(explained({})).toBe(true);
		expect(explained({ ci: { autoInjectCI: true, state: "failing", failingChecks: [], checks: [] } })).toBe(true);
		expect(explained({ ci: { autoInjectCI: true, state: "pending", failingChecks: [], checks: [] } })).toBe(true);
		expect(explained({ review: { decision: "review_required", hasUnresolvedHumanComments: false, unresolvedBy: [] } })).toBe(true);
		// GitHub blocks it for a reason no row names, such as a branch rule.
		expect(explained({ mergeability: { state: "blocked", reasons: [], prUrl: "https://github.com/acme/repo/pull/7" } })).toBe(false);
		// A passing row doesn't say why the checks are unknown.
		expect(explained({
			ci: { autoInjectCI: true, state: "unknown", failingChecks: [], checks: [] },
			mergeability: { state: "mergeable", reasons: [], prUrl: "https://github.com/acme/repo/pull/7" },
			review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] },
		})).toBe(false);
	});

	it("shows checking merge readiness while provider state is pending", () => {
		const presentation = prCardPresentation(
			summary({
				ci: { autoInjectCI: true, state: "pending", failingChecks: [], checks: [] },
				mergeability: { state: "unknown", reasons: [], prUrl: "https://github.com/acme/repo/pull/7" },
			}),
		);

		expect(presentation.readiness?.label).toBe("Checking merge readiness");
		expect(presentation.readiness?.detail).toBe("Waiting for the latest checks and review state.");
	});

	it("prioritizes failing checks over lower-priority review and merge facts", () => {
		const presentation = prCardPresentation(
			summary({
				ci: {
					autoInjectCI: true,
					checks: [],
					state: "failing",
					failingChecks: [{ name: "unit", status: "failed", conclusion: "failure", url: "https://ci/unit" }],
				},
				review: { decision: "review_required", hasUnresolvedHumanComments: false, unresolvedBy: [] },
				mergeability: {
					state: "blocked",
					reasons: ["review_required"],
					prUrl: "https://github.com/acme/repo/pull/7",
				},
			}),
		);

		expect(presentation.primary.label).toBe("Checks failing");
		expect(presentation.primary.links[0]).toMatchObject({ label: "unit", href: "https://ci/unit" });
		expect(presentation.supporting).toEqual([]);
	});

	it("retains running checks as linked supporting state when review is the primary action", () => {
		const presentation = prCardPresentation(
			summary({
				ci: { autoInjectCI: true, state: "pending", failingChecks: [], checks: [] },
				review: { decision: "review_required", hasUnresolvedHumanComments: false, unresolvedBy: [] },
				mergeability: {
					state: "blocked",
					reasons: ["review_required"],
					prUrl: "https://github.com/acme/repo/pull/7",
				},
			}),
		);

		expect(presentation.primary.label).toBe("Review required");
		expect(presentation.supporting[0]).toMatchObject({
			label: "Checks running",
			href: "https://github.com/acme/repo/pull/7/checks",
			breathe: true,
		});
	});

	it("shows running checks instead of an internal provider blocker", () => {
		const presentation = prCardPresentation(
			summary({
				ci: { autoInjectCI: true, state: "pending", failingChecks: [], checks: [] },
				mergeability: {
					state: "unstable",
					reasons: ["blocked_by_provider"],
					prUrl: "https://github.com/acme/repo/pull/7",
				},
			}),
		);

		expect(presentation.primary).toMatchObject({
			key: "ci",
			label: "Checks running",
			href: "https://github.com/acme/repo/pull/7/checks",
			breathe: true,
		});
		expect(presentation.supporting).toEqual([]);
	});

	it("uses customer-facing copy for an unexplained merge blocker", () => {
		const presentation = prCardPresentation(
			summary({
				mergeability: {
					state: "blocked",
					reasons: ["blocked_by_provider"],
					prUrl: "https://github.com/acme/repo/pull/7",
				},
			}),
		);

		expect(presentation.primary).toMatchObject({
			key: "merge",
			label: "Merge unavailable",
			detail: "GitHub currently reports this pull request can't be merged.",
			links: [],
		});
	});

	it("names GitLab when a merge request is blocked", () => {
		const url = "https://gitlab.com/acme/repo/-/merge_requests/7";
		const presentation = prCardPresentation(
			summary({
				url,
				htmlUrl: url,
				provider: "gitlab",
				mergeability: { state: "blocked", reasons: ["blocked_by_provider"], prUrl: url },
			}),
		);

		expect(presentation.primary.detail).toBe("GitLab currently reports this pull request can't be merged.");
		expect(presentation.readiness?.detail).toBe("GitLab currently reports this pull request can't be merged.");
	});
});

describe("merge readiness rows", () => {
	const labels = (pr: SessionPRSummary) => prCardPresentation(pr).readinessRows?.map((row) => row.label);
	const reviewEntry = (reviewerId: string, verdict: "approved" | "changes_requested", submittedAt = "2026-06-15T00:00:00Z") => ({
		autoInjectReview: false,
		reviewerId,
		submittedAt,
		verdict,
	});

	it("splits the conflicts and review rows the way the checks row reads: what it is about, then where it stands", () => {
		const facts = (pr: SessionPRSummary) => prCardPresentation(pr).readinessRows?.filter((row) => row.key !== "ci").map((row) => row.fact);
		// No conflicts, no row: it shows only when there is something to say.
		expect(facts(summary({ review: { decision: "review_required", hasUnresolvedHumanComments: false, unresolvedBy: [] } }))).toEqual([
			{ title: "Review", value: "Required", state: "pending" },
		]);
		expect(facts(summary({
			mergeability: { state: "conflicting", reasons: [], prUrl: "", conflictFiles: [] },
			review: { decision: "approved", hasUnresolvedHumanComments: false, unresolvedBy: [], reviews: [reviewEntry("grace", "approved")] },
		}))).toEqual([
			{ title: "Conflicts", value: "Found", state: "failed" },
			{ title: "Review", value: "Approved by grace", state: "passed" },
		]);
		expect(facts(summary({
			mergeability: { state: "unknown", reasons: [], prUrl: "", conflictFiles: [] },
			review: { decision: "changes_requested", hasUnresolvedHumanComments: false, unresolvedBy: [], reviews: [reviewEntry("linus", "changes_requested")] },
		}))).toEqual([
			{ title: "Conflicts", value: "Unknown", state: "pending" },
			{ title: "Review", value: "Changes requested by linus", state: "failed" },
		]);
	});

	it("shows checks and review, leaving out conflicts when there are none, and says no reviews yet instead of no review required", () => {
		const pr = summary({ review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] } });
		expect(labels(pr)).toEqual(["Checks passing", "No reviews yet"]);
		expect(prCardPresentation(pr).readinessRows?.[1]).toMatchObject({ tone: "passive" });
	});

	it("counts the approvals against the people asked to review", () => {
		const value = (pr: SessionPRSummary) => prCardPresentation(pr).readinessRows?.find((row) => row.key === "review")?.fact?.value;
		const required = (over: Partial<SessionPRSummary>) => summary({ review: { decision: "review_required", hasUnresolvedHumanComments: false, unresolvedBy: [], reviews: [reviewEntry("grace", "approved")] }, ...over });
		expect(value(required({ requestedReviewers: [{ login: "linus" }] }))).toBe("1 of 2 approved");
		// GitHub drops a reviewer from the requested list once they review; one still listed counts once.
		expect(value(required({ requestedReviewers: [{ login: "grace" }, { login: "linus" }] }))).toBe("1 of 2 approved");
		expect(value(required({ requestedReviewers: [] }))).toBe("1 of 1 approved");
		expect(value(summary({ requestedReviewers: [{ login: "linus" }, { login: "ada" }], review: { decision: "review_required", hasUnresolvedHumanComments: false, unresolvedBy: [] } }))).toBe("0 of 2 approved");
	});

	it("says what is still unknown while GitHub is computing", () => {
		const pr = summary({
			ci: { autoInjectCI: true, state: "unknown", failingChecks: [], checks: [] },
			mergeability: { state: "unknown", reasons: [], prUrl: "https://github.com/acme/repo/pull/7" },
			review: { decision: "review_required", hasUnresolvedHumanComments: false, unresolvedBy: [] },
		});
		expect(labels(pr)).toEqual(["Conflicts unknown", "Checks unknown", "Review required"]);
		// The row opens to the checks, each with its own link, so it has none of its own.
		expect(prCardPresentation(pr).readinessRows?.[1]?.href).toBeUndefined();
	});

	it("does not present partial results as passing checks or an empty review history", () => {
		const pr = summary({
			unavailableSections: ["reviews", "checks"],
			ci: { autoInjectCI: true, state: "unknown", failingChecks: [], checks: [{ name: "build", status: "passed" }] },
			review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] },
			mergeability: { state: "unknown", reasons: [], prUrl: "", conflictFiles: [] },
		});
		const card = prCardPresentation(pr);
		expect(card.readinessRows?.find((row) => row.key === "ci")?.checks).toBeUndefined();
		expect(card.readinessRows?.find((row) => row.key === "review")?.fact?.value).toBe("Unknown");
		expect(card.primary.label).toBe("Checks unavailable");
	});

	it("keeps listed checks on the checks row when CI is unknown (#9597)", () => {
		const ciRow = (pr: SessionPRSummary) => prCardPresentation(pr).readinessRows?.find((row) => row.key === "ci");
		// An older daemon reports an all-skipped head as unknown while listing its check.
		const unknownSkipped = summary({ ci: { autoInjectCI: true, state: "unknown", failingChecks: [], checks: [{ name: "rerun", status: "skipped" }] } });
		expect(ciRow(unknownSkipped)).toMatchObject({ label: "Checks unknown", tone: "passive" });
		expect(ciRow(unknownSkipped)?.checks).toEqual({ title: "Checks", counts: [{ state: "skipped", count: 1, label: "1 skipped" }] });
		// Nothing listed: no tally to open.
		expect(ciRow(summary({ ci: { autoInjectCI: true, state: "unknown", failingChecks: [], checks: [] } }))?.checks).toBeUndefined();
		// What the daemon now reports for the same head: passing, with the check still listed.
		const passingSkipped = summary({ ci: { autoInjectCI: true, state: "passing", failingChecks: [], checks: [{ name: "rerun", status: "skipped" }] } });
		expect(ciRow(passingSkipped)).toMatchObject({ label: "Checks passing", tone: "success" });
		expect(ciRow(passingSkipped)?.checks?.counts.map((count) => count.label)).toEqual(["1 skipped"]);
	});

	it("says the checks row as one figure: the failures, else how many of the checks have passed", () => {
		const check = (name: string, status: "passed" | "failed" | "skipped" | "cancelled" | "queued" | "in_progress" | "unknown") => ({ name, status });
		// While they run: passed out of all but skipped, with the running glyph.
		const running = summary({
			ci: { autoInjectCI: true, state: "pending", failingChecks: [], checks: [check("test", "passed"), check("lint", "skipped"), check("build", "in_progress"), check("e2e", "queued")] },
		});
		expect(prChecksTally(running)).toEqual({ title: "Checks", counts: [{ state: "running", count: 1, label: "1/3 passed" }] });
		const row = prCardPresentation(running, {}).readinessRows?.find((status) => status.key === "ci");
		expect(row?.checks?.counts.map((count) => count.label)).toEqual(["1/3 passed"]);
		// Only queued: the pending glyph.
		const queued = summary({ ci: { autoInjectCI: true, state: "pending", failingChecks: [], checks: [check("e2e", "queued")] } });
		expect(prChecksTally(queued)?.counts).toEqual([{ state: "pending", count: 0, label: "0/1 passed" }]);
		// A failure says only the failures; a cancelled run counts as failed.
		const failing = summary({
			ci: { autoInjectCI: true, state: "failing", failingChecks: [], checks: [check("test", "passed"), check("format", "failed"), check("e2e", "cancelled"), check("docs", "unknown")] },
		});
		expect(prChecksTally(failing)?.counts.map((count) => [count.state, count.label])).toEqual([["failed", "2 failing"]]);
		// All done and green: the passes, skipped left out.
		const green = summary({ ci: { autoInjectCI: true, state: "passing", failingChecks: [], checks: [check("test", "passed"), check("lint", "skipped")] } });
		expect(prChecksTally(green)?.counts.map((count) => count.label)).toEqual(["1 passed"]);
		const skipped = summary({ ci: { autoInjectCI: true, state: "passing", failingChecks: [], checks: [check("lint", "skipped")] } });
		expect(prChecksTally(skipped)?.counts.map((count) => count.label)).toEqual(["1 skipped"]);
		expect(prChecksTally(summary({ ci: { autoInjectCI: true, state: "unknown", failingChecks: [], checks: [] } }))).toBeUndefined();
	});

	it("names reviewers by their newest verdict", () => {
		const pr = summary({
			review: {
				decision: "changes_requested",
				hasUnresolvedHumanComments: false,
				unresolvedBy: [],
				reviews: [reviewEntry("ada", "changes_requested", "2026-06-14T00:00:00Z"), reviewEntry("ada", "approved"), reviewEntry("lin", "changes_requested")],
			},
		});
		expect(labels(pr)).toEqual(["Checks passing", "Changes requested by lin"]);
	});

	it("keeps a voluntary review when no review is required", () => {
		const pr = summary({
			review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [], reviews: [reviewEntry("ada", "approved")] },
		});
		expect(labels(pr)?.at(-1)).toBe("Approved by ada");
	});

	it("shows unresolved comments, which still block the merge without a review rule", () => {
		const pr = summary({
			review: { decision: "none", hasUnresolvedHumanComments: true, unresolvedBy: [{ count: 2, links: [], reviewerId: "ada" }] },
		});
		expect(prCardPresentation(pr).readinessRows?.at(-1)).toMatchObject({ label: "2 unresolved comments", tone: "warning" });
	});

	it("shows a merge conflict in the conflicts row", () => {
		const pr = summary({ mergeability: { state: "conflicting", reasons: [], prUrl: "https://github.com/acme/repo/pull/7" } });
		expect(prCardPresentation(pr).readinessRows?.[0]).toMatchObject({ label: "Merge conflict", tone: "error" });
	});
});

describe("readinessSignals", () => {
	const review = (over: Partial<SessionPRSummary["review"]>) => summary({ review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [], ...over } });
	const approved = (reviewerId: string) => ({ reviewerId, verdict: "approved" as const, submittedAt: "2026-10-20T10:00:00Z", autoInjectReview: false });

	it("says nothing with no open comments and no reviews", () => {
		expect(readinessSignals(review({}))).toEqual([]);
	});

	it("counts unresolved comments, falling back to the reviewers' counts", () => {
		expect(readinessSignals(review({ unresolvedThreadCount: 2 }))).toEqual([{ key: "comments", count: 2, tone: "neutral", label: "2 unresolved comments" }]);
		expect(readinessSignals(review({ unresolvedBy: [{ reviewerId: "lin", count: 3, links: [] }] }))[0]).toMatchObject({ key: "comments", count: 3 });
		expect(readinessSignals(review({ unresolvedThreadCount: 0, resolvedBy: [{ reviewerId: "lin", count: 4, links: [] }] }))).toEqual([]);
	});

	it("counts approvals, in the colour of where the review stands", () => {
		expect(readinessSignals(review({ decision: "approved", reviews: [approved("lin")] }))).toEqual([{ key: "approvals", count: 1, tone: "success", label: "Approved by lin" }]);
		// Approved with no reviews loaded: no count is made up.
		expect(readinessSignals(review({ decision: "approved" }))).toEqual([]);
		expect(readinessSignals(review({ decision: "review_required", reviews: [approved("lin")] }))[0]).toMatchObject({ count: 1, tone: "review" });
		expect(readinessSignals(review({ decision: "review_required" }))[0]).toMatchObject({ count: 0, tone: "review" });
		expect(readinessSignals(review({ decision: "review_required" }))[0]).not.toHaveProperty("of");
		expect(readinessSignals(review({ decision: "changes_requested", reviews: [{ reviewerId: "sam", verdict: "changes_requested", submittedAt: "2026-10-20T10:00:00Z", autoInjectReview: false }] }))[0]).toMatchObject({ count: 0, tone: "error", label: "Changes requested by sam" });
	});

	it("counts approvals against the people asked while a review is required", () => {
		const required = (requestedReviewers: { login: string }[], reviews: ReturnType<typeof approved>[] = []) =>
			summary({ requestedReviewers, review: { decision: "review_required", hasUnresolvedHumanComments: false, unresolvedBy: [], reviews } });
		expect(readinessSignals(required([{ login: "ada" }, { login: "linus" }]))[0]).toMatchObject({ key: "approvals", count: 0, of: 2 });
		// A reviewer still listed after approving counts once.
		expect(readinessSignals(required([{ login: "lin" }, { login: "ada" }], [approved("lin")]))[0]).toMatchObject({ count: 1, of: 2 });
	});

	it("puts them on the card's presentation only when there is something to say", () => {
		expect(prCardPresentation(review({ decision: "approved", reviews: [approved("lin")] })).readinessSignals).toHaveLength(1);
		expect(prCardPresentation(review({})).readinessSignals).toBeUndefined();
	});
});

describe("prCheckedOut", () => {
	const pr = { headSha: "abc", sourceBranch: "lab/show" } as SessionPRSummary;
	const branch = (over: Partial<SessionBranchState>) => ({ behind: 0, commits: 1, conflicts: false, unpushed: 0, ...over });

	it("is true on the PR's commit or tracking its branch, even with newer local work", () => {
		expect(prCheckedOut(pr, branch({ head: "abc" }))).toBe(true);
		expect(prCheckedOut(pr, branch({ head: "def", remoteBranch: "origin/lab/show" }))).toBe(true);
	});

	it("is false on another branch, and true until the branch is observed", () => {
		expect(prCheckedOut(pr, branch({ head: "def", remoteBranch: "origin/ao/task/root" }))).toBe(false);
		// A branch whose name only ends the same way is another branch.
		expect(prCheckedOut(pr, branch({ head: "def", remoteBranch: "origin/team/lab/show" }))).toBe(false);
		expect(prCheckedOut(pr, branch({ head: "def" }))).toBe(false);
		expect(prCheckedOut(pr, undefined)).toBe(true);
	});
});

describe("prThreadDiffUrl", () => {
	it("points a GitHub review comment at the PR's files", () => {
		expect(prThreadDiffUrl("https://github.com/acme/app/pull/24#discussion_r42")).toBe("https://github.com/acme/app/pull/24/files#r42");
	});

	it("leaves any other link alone", () => {
		const url = "https://gitlab.com/acme/app/-/merge_requests/9#note_1";
		expect(prThreadDiffUrl(url)).toBe(url);
	});
});

describe("prBrowserUrl", () => {
	it("normalizes issue-shaped GitHub PR URLs to the pull request page", () => {
		expect(
			prBrowserUrl(
				summary({
					url: "https://github.com/acme/repo/issues/7",
					htmlUrl: "https://github.com/acme/repo/issues/7",
				}),
			),
		).toBe("https://github.com/acme/repo/pull/7");
	});

	it("normalizes GitLab merge request URLs", () => {
		expect(
			prBrowserUrl(
				summary({
					provider: "gitlab",
					url: "https://gitlab.com/acme/repo/-/merge_requests/7",
					htmlUrl: "https://gitlab.com/acme/repo/-/merge_requests/7",
					mergeability: {
						state: "mergeable",
						reasons: [],
						prUrl: "https://gitlab.com/acme/repo/-/merge_requests/7",
					},
				}),
			),
		).toBe("https://gitlab.com/acme/repo/-/merge_requests/7");
	});

	it("strips query params and fragments from GitLab MR URLs", () => {
		expect(
			prBrowserUrl(
				summary({
					provider: "gitlab",
					url: "https://gitlab.com/acme/repo/-/merge_requests/7/diffs?view=inline#note_123",
					htmlUrl: "https://gitlab.com/acme/repo/-/merge_requests/7/diffs?view=inline#note_123",
					mergeability: {
						state: "mergeable",
						reasons: [],
						prUrl: "https://gitlab.com/acme/repo/-/merge_requests/7",
					},
				}),
			),
		).toBe("https://gitlab.com/acme/repo/-/merge_requests/7");
	});
});

describe("sessionPRDisplaySummaries", () => {
	it("leaves lifecycle timing absent for fallback PR facts until provider times arrive", () => {
		const [fallback] = sessionPRDisplaySummaries(
			session([
				{
					url: "https://github.com/acme/repo/pull/7",
					number: 7,
					state: "open",
					ci: "passing",
					review: "none",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-06-15T11:00:00Z",
				},
			]),
		);

		expect(fallback.updatedAt).toBe("2026-06-15T11:00:00Z");
		expect(fallback.createdAt).toBeUndefined();
		expect(fallback.stateChangedAt).toBeUndefined();
	});

	it("deduplicates repeated API summaries before rendering", () => {
		const got = sessionPRDisplaySummaries(session([]), [
			summary({ number: 7, title: "first observed PR #7" }),
			summary({ number: 7, title: "duplicate PR #7" }),
			summary({ number: 8, title: "PR #8", url: "https://github.com/acme/repo/pull/8", htmlUrl: "https://github.com/acme/repo/pull/8" }),
		]);

		expect(got.map((pr) => pr.number)).toEqual([7, 8]);
		expect(got[0].title).toBe("first observed PR #7");
	});

	it("keeps same-number PRs from different repositories distinct", () => {
		const got = sessionPRDisplaySummaries(session([]), [
			summary({
				url: "https://github.com/acme/api/pull/7",
				htmlUrl: "https://github.com/acme/api/pull/7",
				repo: "acme/api",
				number: 7,
				title: "API PR #7",
			}),
			summary({
				url: "https://github.com/acme/web/pull/7",
				htmlUrl: "https://github.com/acme/web/pull/7",
				repo: "acme/web",
				number: 7,
				title: "Web PR #7",
			}),
		]);

		expect(got.map((pr) => pr.title)).toEqual(["API PR #7", "Web PR #7"]);
	});

	it("keeps same-number PRs with the same repository basename from different owners distinct", () => {
		const got = sessionPRDisplaySummaries(session([]), [
			summary({
				url: "https://github.com/acme/repo/pull/7",
				htmlUrl: "https://github.com/acme/repo/pull/7",
				repo: "acme/repo",
				number: 7,
				title: "Acme PR #7",
				headSha: "acme-head",
			}),
			summary({
				url: "https://github.com/other/repo/pull/7",
				htmlUrl: "https://github.com/other/repo/pull/7",
				repo: "other/repo",
				number: 7,
				title: "Other PR #7",
				headSha: "other-head",
			}),
		]);

		expect(got.map((pr) => pr.title)).toEqual(["Acme PR #7", "Other PR #7"]);
	});

	it("uses the enriched summary for a unique session fact when URL identities differ", () => {
		const got = sessionPRDisplaySummaries(
			session([
				{
					url: "https://example.com/pr/8",
					number: 8,
					state: "draft",
					ci: "pending",
					review: "none",
					mergeability: "unknown",
					reviewComments: false,
					updatedAt: "2026-06-15T10:00:00Z",
				},
			]),
			[
				summary({
					number: 8,
					url: "https://api.github.com/repos/acme/repo/pulls/8",
					htmlUrl: "https://github.com/acme/repo/pull/8",
					title: "enriched PR #8",
				}),
			],
		);

		expect(got).toHaveLength(1);
		expect(got[0]).toMatchObject({
			number: 8,
			title: "enriched PR #8",
			htmlUrl: "https://github.com/acme/repo/pull/8",
		});
	});

	it("keeps a same-number summary for another repository after an exact fact match", () => {
		const got = sessionPRDisplaySummaries(
			session([
				{
					url: "https://github.com/acme/api/pull/7",
					number: 7,
					state: "open",
					ci: "passing",
					review: "approved",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-06-15T10:00:00Z",
				},
			]),
			[
				summary({
					url: "https://github.com/acme/api/pull/7",
					htmlUrl: "https://github.com/acme/api/pull/7",
					repo: "acme/api",
					number: 7,
					title: "API PR #7",
				}),
				summary({
					url: "https://github.com/acme/web/pull/7",
					htmlUrl: "https://github.com/acme/web/pull/7",
					repo: "acme/web",
					number: 7,
					title: "Web PR #7",
				}),
			],
		);

		expect(got.map((pr) => pr.title)).toEqual(["API PR #7", "Web PR #7"]);
	});

	it("deduplicates repeated session facts and uses the enriched summary for the surviving card", () => {
		const got = sessionPRDisplaySummaries(
			session([
				{
					url: "https://github.com/acme/repo/pull/7",
					number: 7,
					state: "open",
					ci: "pending",
					review: "none",
					mergeability: "unknown",
					reviewComments: false,
					updatedAt: "2026-06-15T10:00:00Z",
				},
				{
					url: "https://github.com/acme/repo/issues/7",
					number: 7,
					state: "open",
					ci: "passing",
					review: "approved",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-06-15T11:00:00Z",
				},
			]),
			[
				summary({ number: 7, title: "enriched PR #7", ci: { autoInjectCI: true, state: "passing", failingChecks: [], checks: [] } }),
				summary({ number: 7, title: "duplicate enriched PR #7" }),
			],
		);

		expect(got).toHaveLength(1);
		expect(got[0]).toMatchObject({ number: 7, title: "enriched PR #7", ci: { state: "passing" } });
	});

	it("keeps the next selected session's PR list independent after a duplicated list", () => {
		const firstSelection = sessionPRDisplaySummaries(
			session([
				{
					url: "https://github.com/acme/repo/pull/7",
					number: 7,
					state: "open",
					ci: "passing",
					review: "approved",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-06-15T10:00:00Z",
				},
				{
					url: "https://github.com/acme/repo/issues/7",
					number: 7,
					state: "open",
					ci: "passing",
					review: "approved",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-06-15T11:00:00Z",
				},
			]),
			[summary({ number: 7 }), summary({ number: 7 })],
		);
		const nextSelection = sessionPRDisplaySummaries(
			session([
				{
					url: "https://github.com/acme/repo/pull/9",
					number: 9,
					state: "open",
					ci: "passing",
					review: "approved",
					mergeability: "mergeable",
					reviewComments: false,
					updatedAt: "2026-06-15T12:00:00Z",
				},
			]),
		);

		expect(firstSelection.map((pr) => pr.number)).toEqual([7]);
		expect(nextSelection.map((pr) => pr.number)).toEqual([9]);
	});
});

describe("prSummaryParts", () => {
	it("always returns CI, Merge, and Review parts", () => {
		expect(prSummaryParts(summary()).map((part) => part.label)).toEqual(["CI", "Merge", "Review"]);
	});

	it("details active CI, merge, and review blockers under their parts", () => {
		const parts = prSummaryParts(
			summary({
				ci: {
					autoInjectCI: true,
					checks: [],
					state: "failing",
					failingChecks: [
						{ name: "copy-check", status: "failed", conclusion: "failure", url: "https://checks.example/copy" },
					],
				},
				review: {
					decision: "changes_requested",
					hasUnresolvedHumanComments: true,
					unresolvedBy: [
						{
							reviewerId: "alice",
							count: 6,
							links: [
								{
									url: "https://github.com/acme/repo/pull/7#discussion_r1",
									file: "main.go",
									line: 12,
									autoInjectReview: true,
								},
							],
						},
					],
				},
				mergeability: {
					state: "blocked",
					reasons: ["behind_base"],
					prUrl: "https://github.com/acme/repo/pull/7",
				},
			}),
		);

		expect(parts.map((part) => part.key)).toEqual(["ci", "merge", "review"]);
		expect(parts.find((part) => part.key === "ci")).toMatchObject({
			status: "Failing",
			summary: undefined,
			tone: "error",
		});
		expect(parts.find((part) => part.key === "ci")?.links[0]).toMatchObject({
			label: "copy-check",
			href: "https://checks.example/copy",
		});
		expect(parts.find((part) => part.key === "merge")).toMatchObject({
			status: "Blocked",
			summary: undefined,
			tone: "warning",
		});
		expect(parts.find((part) => part.key === "review")).toMatchObject({
			status: "Changes requested",
			summary: undefined,
			tone: "warning",
		});
		expect(parts.find((part) => part.key === "review")?.links[0]).toMatchObject({
			label: "alice +5",
			href: "https://github.com/acme/repo/pull/7#discussion_r1",
		});
	});

	it("links failing CI checks to their provider URLs", () => {
		const parts = prSummaryParts(
			summary({
				ci: {
					autoInjectCI: true,
					checks: [],
					state: "failing",
					failingChecks: [
						{ name: "unit", status: "failed", conclusion: "failure", url: "https://checks.example/unit" },
						{ name: "lint", status: "failed", conclusion: "failure", url: "https://checks.example/lint" },
						{ name: "build", status: "failed", conclusion: "failure", url: "https://checks.example/build" },
						{ name: "types", status: "failed", conclusion: "failure", url: "https://checks.example/types" },
					],
				},
			}),
		);

		const ciPart = parts.find((part) => part.key === "ci");
		expect(ciPart?.links).toEqual([
			{ label: "unit", href: "https://checks.example/unit", title: "failure" },
			{ label: "lint", href: "https://checks.example/lint", title: "failure" },
			{ label: "build", href: "https://checks.example/build", title: "failure" },
		]);
		expect(ciPart?.overflowLabel).toBe("+1 check");
	});

	it("prefers the submitted review summary over inline comments", () => {
		const parts = prSummaryParts(
			summary({
				review: {
					decision: "changes_requested",
					hasUnresolvedHumanComments: true,
					unresolvedBy: [
						{
							reviewerId: "alice",
							count: 2,
							reviewUrl: "https://github.com/acme/repo/pull/7#pullrequestreview-1",
							links: [
								{
									url: "https://github.com/acme/repo/pull/7#discussion_r1",
									file: "main.go",
									line: 12,
									autoInjectReview: true,
								},
								{
									url: "https://github.com/acme/repo/pull/7#discussion_r2",
									file: "test.go",
									line: 20,
									autoInjectReview: true,
								},
							],
						},
					],
				},
			}),
		);

		expect(parts.find((part) => part.key === "review")?.links[0]).toMatchObject({
			label: "alice +1",
			href: "https://github.com/acme/repo/pull/7#pullrequestreview-1",
			title: "Open requested-changes review from alice",
		});
	});

	it("falls back to the first inline comment when no review summary exists", () => {
		const parts = prSummaryParts(
			summary({
				review: {
					decision: "changes_requested",
					hasUnresolvedHumanComments: true,
					unresolvedBy: [
						{
							reviewerId: "alice",
							count: 2,
							links: [
								{
									url: "https://github.com/acme/repo/pull/7#discussion_r1",
									file: "main.go",
									line: 12,
									autoInjectReview: true,
								},
								{
									url: "https://github.com/acme/repo/pull/7#discussion_r2",
									file: "test.go",
									line: 20,
									autoInjectReview: true,
								},
							],
						},
					],
				},
			}),
		);

		expect(parts.find((part) => part.key === "review")?.links[0]).toMatchObject({
			label: "alice +1",
			href: "https://github.com/acme/repo/pull/7#discussion_r1",
			title: "2 unresolved comments from alice",
		});
	});

	it("falls back to the PR page when review summary and inline comment URLs are missing", () => {
		const parts = prSummaryParts(
			summary({
				url: "https://github.com/acme/repo/issues/7",
				htmlUrl: "https://github.com/acme/repo/issues/7",
				review: {
					decision: "changes_requested",
					hasUnresolvedHumanComments: true,
					unresolvedBy: [{ reviewerId: "alice", count: 1, links: [] }],
				},
			}),
		);

		expect(parts.find((part) => part.key === "review")?.links[0]).toMatchObject({
			label: "alice",
			href: "https://github.com/acme/repo/pull/7",
			title: "Open pull request for alice",
		});
	});

	it("shows bot reviewers with a bot label", () => {
		const parts = prSummaryParts(
			summary({
				review: {
					decision: "changes_requested",
					hasUnresolvedHumanComments: false,
					unresolvedBy: [
						{
							reviewerId: "copilot",
							count: 0,
							reviewUrl: "https://github.com/acme/repo/pull/7#pullrequestreview-2",
							isBot: true,
							links: [],
						},
					],
				},
			}),
		);

		expect(parts.find((part) => part.key === "review")?.links[0]).toMatchObject({
			label: "copilot bot",
			href: "https://github.com/acme/repo/pull/7#pullrequestreview-2",
			title: "Open requested-changes review from copilot bot",
		});
	});

	it("links merge conflicts to the PR page instead of the host's conflicts subpage", () => {
		const parts = prSummaryParts(
			summary({
				url: "https://github.com/acme/repo/issues/7",
				htmlUrl: "https://github.com/acme/repo/issues/7",
				mergeability: {
					state: "conflicting",
					reasons: [],
					prUrl: "https://github.com/acme/repo/issues/7",
				},
			}),
		);

		expect(parts.find((part) => part.key === "merge")).toMatchObject({
			status: "Conflict",
			summary: undefined,
		});
		expect(parts.find((part) => part.key === "merge")?.links[0]).toMatchObject({
			label: "conflicts",
			href: "https://github.com/acme/repo/pull/7",
		});
	});

	it("keeps closed or merged PR summaries to the three status parts", () => {
		const parts = prSummaryParts(
			summary({
				state: "merged",
				ci: {
					autoInjectCI: true,
					checks: [],
					state: "failing",
					failingChecks: [{ name: "unit", status: "failed", conclusion: "failure" }],
				},
				review: { decision: "changes_requested", hasUnresolvedHumanComments: true, unresolvedBy: [] },
				mergeability: { state: "conflicting", reasons: ["conflicts"], prUrl: "https://github.com/acme/repo/pull/7" },
			}),
		);

		expect(parts).toHaveLength(3);
		expect(parts.find((part) => part.key === "merge")?.links).toEqual([]);
		expect(parts.find((part) => part.key === "review")?.links).toEqual([]);
	});

	it("puts draft readiness under Review", () => {
		const parts = prSummaryParts(
			summary({ state: "draft", review: { decision: "none", hasUnresolvedHumanComments: false, unresolvedBy: [] } }),
		);

		expect(parts.find((part) => part.key === "review")).toMatchObject({
			status: "None",
			summary: "Draft PR · Not ready for review",
		});
	});
});

describe("pull request repositories", () => {
	it("reads owner/name from GitHub and GitLab pull request URLs", async () => {
		const { prRepositoryFromUrl } = await import("./pr-display");
		expect(prRepositoryFromUrl("https://github.com/acme/11x/pull/12")).toBe("acme/11x");
		expect(prRepositoryFromUrl("https://gitlab.com/acme/app/-/merge_requests/3")).toBe("acme/app");
		expect(prRepositoryFromUrl("https://gitlab.com/group/subgroup/app/-/merge_requests/3")).toBe("group/subgroup/app");
		expect(prRepositoryFromUrl("not a url")).toBeUndefined();
	});

	it("tells when a session's pull requests span repositories", async () => {
		const { prsSpanRepositories } = await import("./pr-display");
		expect(prsSpanRepositories([{ url: "https://github.com/acme/a/pull/1" }, { url: "https://github.com/acme/a/pull/2" }])).toBe(false);
		expect(prsSpanRepositories([{ url: "https://github.com/acme/a/pull/1" }, { url: "https://github.com/acme/b/pull/1" }])).toBe(true);
	});

	it("calls a repository by its short name, and by its full name when two owners share it", async () => {
		const { prRepositoryLabels, prRepositoryShortName } = await import("./pr-display");
		expect(prRepositoryShortName("acme-platform/landing-site")).toBe("landing-site");
		expect(prRepositoryShortName("landing-site")).toBe("landing-site");
		const apart = prRepositoryLabels([{ repo: "acme-platform/landing-site" }, { repo: "acme-platform/control-plane" }]);
		expect(apart.get("acme-platform/landing-site")).toBe("landing-site");
		expect(apart.get("acme-platform/control-plane")).toBe("control-plane");
		// A fork and its upstream share a short name, so each keeps its owner.
		const fork = prRepositoryLabels([{ repo: "acme/app" }, { repo: "ada/app" }, { url: "https://github.com/acme/docs/pull/3" }]);
		expect(fork.get("acme/app")).toBe("acme/app");
		expect(fork.get("ada/app")).toBe("ada/app");
		expect(fork.get("acme/docs")).toBe("docs");
	});
});

// GitHub reports no status rollup for a head nothing checks, which reaches the
// client as CI "unknown", the same as checks not read yet.
describe("a PR nothing checks", () => {
	const unknownCI = { autoInjectCI: true, state: "unknown" as const, failingChecks: [], checks: [] };
	const unchecked = (overrides: Partial<SessionPRSummary> = {}) => summary({ ci: unknownCI, detailsObservedAt: "2026-06-15T00:00:00Z", ...overrides });

	it("is told apart from unread checks only by details that loaded with none", () => {
		expect(prHasNoChecks(unchecked())).toBe(true);
		expect(prHasNoChecks(unchecked({ detailsObservedAt: undefined }))).toBe(false);
		expect(prHasNoChecks(unchecked({ ci: { ...unknownCI, failingChecks: [{ name: "test", status: "cancelled", conclusion: "cancelled" }] } }))).toBe(false);
		expect(prHasNoChecks(summary({ detailsObservedAt: "2026-06-15T00:00:00Z" }))).toBe(false);
	});

	it("waits for checks that may still be starting, right after the PR changed", () => {
		const changed = Date.parse("2026-11-12T10:00:00Z");
		const fresh = unchecked({ updatedAt: "2026-11-12T10:00:00Z" });
		expect(prHasNoChecks(fresh, changed + 10_000)).toBe(false);
		expect(prHasNoChecks(fresh, changed + PR_NO_CHECKS_SETTLE_MS)).toBe(true);
		expect(noChecksSettlesAt(fresh)).toBe(changed + PR_NO_CHECKS_SETTLE_MS);
		expect(noChecksSettlesAt(summary({ detailsObservedAt: "2026-06-15T00:00:00Z" }))).toBeUndefined();
	});

	it("allows merging an unchecked PR only with an explicit noChecks result", () => {
		expect(prSummaryBlockReason(unchecked())).toBeUndefined();
		expect(prCanMerge(unchecked(), { noChecks: true })).toBe(true);
		expect(prCanMerge(unchecked())).toBe(false);
		expect(prSummaryBlockReason(unchecked({ detailsObservedAt: undefined }))).toBe("checking");
		expect(prSummaryBlockReason(unchecked({ mergeability: { state: "unknown", reasons: [], prUrl: "" } }))).toBe("checking");
	});

	it("reads as mergeable with no checks on the PR view card", () => {
		const view = prCardPresentation(unchecked(), { noChecks: true });
		expect(view.readiness?.label).toBe("Mergeable");
		expect(view.readinessRows?.map((row) => row.label)).toContain("No checks reported");
		expect(view.statusRows?.map((row) => row.label)).toEqual(["Review status"]);
		expect(prCardPresentation(unchecked()).readiness?.label).toBe("Checking merge readiness");
	});
});

describe("prMergeRoute", () => {
	it.each([
		[undefined, "ao"],
		[{ permission: "write", via: "ao" }, "ao"],
		[{ permission: "write", via: "github" }, "github"],
		[{ permission: "read", via: "none" }, "maintainer"],
		// An unknown permission follows where AO says a merge can happen: AO
		// can't merge as the person on a repository it can't write to (no App,
		// no token of theirs), so that one merges on GitHub.
		[{ permission: "unknown", via: "github" }, "github"],
		[{ permission: "unknown", via: "ao" }, "ao"],
		[{ permission: "unknown", via: "none" }, "maintainer"],
	] as const)("maps %j to %s", (mergeAccess, route) => {
		expect(prMergeRoute({ mergeAccess })).toBe(route);
	});

	// A newer control plane may name a permission or route this app does not
	// know: it keeps Merge, as for an older control plane that says nothing,
	// and the control plane still refuses a merge GitHub would refuse.
	it.each([
		{ permission: "admin", via: "ao" },
		{ permission: "write", via: "queue" },
		{ permission: "maintain", via: "elsewhere" },
	])("keeps Merge for an unknown mergeAccess %j", (mergeAccess) => {
		expect(prMergeRoute({ mergeAccess } as unknown as Parameters<typeof prMergeRoute>[0])).toBe("ao");
	});
});

describe("a ready PR only a maintainer can merge", () => {
	it("is ready for a maintainer, not ready to merge, on the card", () => {
		const presentation = prCardPresentation(summary({ mergeAccess: { permission: "read", via: "none" } }));
		expect(presentation.primary.label).toBe("Ready for a maintainer");
		expect(presentation.primary.tone).toBe("neutral");
	});

	it("stays ready to merge for anyone who can merge it, here or on GitHub", () => {
		expect(prCardPresentation(summary({ mergeAccess: { permission: "write", via: "ao" } })).primary.label).toBe("Ready to merge");
		expect(prCardPresentation(summary({ mergeAccess: { permission: "write", via: "github" } })).primary.label).toBe("Ready to merge");
		expect(prCardPresentation(summary()).primary.label).toBe("Ready to merge");
	});

	it("still names what blocks it first", () => {
		const presentation = prCardPresentation(summary({ mergeAccess: { permission: "read", via: "none" }, ci: { autoInjectCI: true, state: "failing", failingChecks: [], checks: [] } }));
		expect(presentation.primary.label).toBe("Checks failing");
	});
});

describe("merge queue", () => {
	const blocked = { state: "blocked" as const, reasons: ["blocked_by_provider"], prUrl: "", conflictFiles: [] };

	it("doesn't call a queued PR blocked, and doesn't offer to merge it again", () => {
		const queued = summary({ mergeQueueRequired: true, mergeability: blocked, mergeQueue: { state: "awaiting_checks", position: 2, estimatedSecondsToMerge: 540 } });
		expect(prCanMerge(queued)).toBe(false);
		const view = prCardPresentation(queued);
		expect(view.primary).toMatchObject({ key: "merge", label: "In merge queue", tone: "neutral", detail: "Queue checks running · Position 2 · about 9 min" });
		expect(view.readiness).toMatchObject({ label: "In merge queue", tone: "neutral" });
		const merge = prSummaryParts(queued).find((part) => part.key === "merge");
		expect(merge).toMatchObject({ status: "In merge queue", tone: "neutral", summary: "Queue checks running · Position 2 · about 9 min" });
		expect(prStatusRows(queued).find((row) => row.key === "merge")?.value).toBe("In merge queue");
	});

	it("describes each queue state, with what the provider gives of position and estimate", () => {
		const entry = (state: NonNullable<SessionPRSummary["mergeQueue"]>["state"], position = 1, estimatedSecondsToMerge?: number) => ({ state, position, estimatedSecondsToMerge });
		expect(prMergeQueueDetail(entry("queued", 4))).toBe("Waiting in the queue · Position 4");
		expect(prMergeQueueDetail(entry("mergeable"))).toBe("Ready to merge · Position 1");
		expect(prMergeQueueDetail(entry("locked", 0))).toBe("Merging");
		expect(prMergeQueueDetail(entry("unmergeable", 2))).toBe("Failed in the queue · Position 2");
		// Under a minute still reads as a minute, not zero.
		expect(prMergeQueueDetail(entry("awaiting_checks", 1, 20))).toBe("Queue checks running · Position 1 · about 1 min");
		expect(prCardPresentation(summary({ mergeQueue: entry("unmergeable") })).primary.tone).toBe("warning");
	});

	it("holds a queue PR to the same readiness as any other", () => {
		expect(prCanMerge(summary({ mergeQueueRequired: true }))).toBe(true);
		expect(prCardPresentation(summary({ mergeQueueRequired: true })).primary.label).toBe("Ready to merge");
		expect(prCanMerge(summary({ mergeQueueRequired: true, mergeability: blocked }))).toBe(false);
		expect(prCanMerge(summary({ mergeQueueRequired: true, ci: { autoInjectCI: true, state: "failing", failingChecks: [], checks: [] } }))).toBe(false);
	});

	it("ignores a queue entry left on a PR that is no longer open", () => {
		const entry = { state: "queued" as const, position: 1 };
		expect(prMergeQueueEntry(summary({ state: "merged", mergeQueue: entry }))).toBeUndefined();
		expect(prCardPresentation(summary({ state: "merged", mergeQueue: entry })).primary).toMatchObject({ label: "Pull request merged", tone: "merged" });
		expect(prCardPresentation(summary({ state: "closed", mergeQueue: entry })).primary.tone).toBe("passive");
		expect(prMergeQueueEntry(summary({ mergeQueue: entry }))).toEqual(entry);
	});

	it("changes nothing for a PR whose base has no queue", () => {
		expect(prCanMerge(summary())).toBe(true);
		expect(prCardPresentation(summary()).primary.label).toBe("Ready to merge");
		expect(prCardPresentation(summary({ mergeability: blocked })).primary.label).toBe("Merge unavailable");
	});
});

describe("samePRUrl", () => {
	it("matches one PR spelled two ways, never by number alone", () => {
		expect(samePRUrl("https://github.com/acme/repo/pull/7", "https://github.com/acme/repo/pull/7?tab=files#top")).toBe(true);
		expect(samePRUrl("https://github.com/acme/repo/issues/7", "https://github.com/acme/repo/pull/7")).toBe(true);
		expect(samePRUrl("https://github.com/acme/repo/pull/7", "https://github.com/acme/other/pull/7")).toBe(false);
		expect(samePRUrl("not a url 7", "also not 7")).toBe(false);
		expect(samePRUrl("https://gitlab.com/group/sub/one/-/merge_requests/3", "https://gitlab.com/group/sub/one/-/merge_requests/3/diffs")).toBe(true);
		expect(samePRUrl("https://gitlab.com/group/sub/one/-/merge_requests/3", "https://gitlab.com/group/sub/two/-/merge_requests/3")).toBe(false);
		expect(samePRUrl(undefined, "https://github.com/acme/repo/pull/7")).toBe(false);
	});
});

describe("prQuickStatus", () => {
	const checks = (...statuses: SessionPRSummary["ci"]["checks"][number]["status"][]) => statuses.map((status) => ({ status }));

	it("says how many checks fail, and how many still run, as GitHub does", () => {
		const status = prQuickStatus({ state: "open", ci: "failing" }, checks("failed", "passed", "passed", "in_progress", "skipped"));
		expect(status.label).toBe("1 failing · 1 running");
		expect(status.className).toBe("text-error");
		expect(status.checks).toEqual({ state: "failed", count: 1, total: 4, breakdown: { passed: 2, failed: 1, running: 1, skipped: 1 } });
	});

	it("says how many checks passed while they run", () => {
		expect(prQuickStatus({ state: "open", ci: "pending" }, checks("passed", "passed", "queued", "in_progress", "skipped")).label).toBe("2/4 checks passed");
	});

	it("does not count cancelled checks as failures", () => {
		const status = prQuickStatus({ state: "open", ci: "failing" }, checks("failed", "cancelled", "passed", "passed"));
		expect(status.label).toBe("1 failing");
	});

	it("reads a run the provider still calls pending as failing once a check fails", () => {
		const status = prQuickStatus({ state: "open", ci: "pending", review: "changes_requested" }, checks("failed", "passed", "queued", "queued", "skipped"));
		expect(status).toEqual({ label: "1 failing · 2 running", className: "text-error", dotClassName: "bg-error", checks: { state: "failed", count: 1, total: 4, breakdown: { passed: 1, failed: 1, running: 2, skipped: 1 } } });
	});

	it("keeps a pending run neutral while the listed checks are still the last commit's", () => {
		// Just after a push the facts say pending while the summary still lists the old run's failure.
		const listed = checks("failed", "passed", "passed");
		expect(prQuickStatus({ state: "open", ci: "pending" }, listed, "failing")).toEqual({ label: "Checks running", className: "text-muted-foreground" });
		expect(prQuickStatus({ state: "open", ci: "pending" }, listed, "pending").label).toBe("1 failing");
	});

	it("shows green when every check that ran passed and the rest were cancelled", () => {
		const status = prQuickStatus({ state: "open", ci: "failing", mergeability: "blocked" }, checks("passed", "passed", "cancelled", "skipped"));
		expect(status).toEqual({ label: "2/2 checks passed", className: "text-success", checks: { state: "passed", count: 2, total: 2, breakdown: { passed: 2, failed: 0, running: 0, skipped: 2 } } });
		expect(prQuickStatus({ state: "open", ci: "failing", mergeability: "mergeable" }, checks("passed", "cancelled")).label).toBe("Ready to merge");
	});

	it("reads a run where every check was cancelled as cancelled, not failing", () => {
		expect(prQuickStatus({ state: "open", ci: "failing" }, checks("cancelled", "cancelled", "skipped"))).toEqual({ label: "Checks cancelled", className: "text-muted-foreground" });
	});

	it("keeps a run with cancellations running while other checks still run", () => {
		const status = prQuickStatus({ state: "open", ci: "failing" }, checks("passed", "cancelled", "in_progress"));
		expect(status).toEqual({ label: "1/2 checks passed", className: "text-muted-foreground", checks: { state: "running", count: 1, total: 2, breakdown: { passed: 1, failed: 0, running: 1, skipped: 1 } } });
	});

	it("splits every listed check the way GitHub colours them", () => {
		const status = prQuickStatus({ state: "open", ci: "pending" }, checks("passed", "queued", "in_progress", "unknown", "failed", "skipped", "cancelled"));
		expect(status.checks?.breakdown).toEqual({ passed: 1, failed: 1, running: 3, skipped: 2 });
		expect(prChecksBreakdownLabel(status.checks!.breakdown)).toBe("1 failing · 3 running · 1 passed · 2 skipped");
		expect(prChecksBreakdownLabel({ passed: 4, failed: 0, running: 0, skipped: 0 })).toBe("4 passed");
	});

	it("keeps the plain wording when the checks are not listed", () => {
		expect(prQuickStatus({ state: "open", ci: "pending" }).label).toBe("Checks running");
		expect(prQuickStatus({ state: "open", ci: "failing" }, []).label).toBe("Checks failing");
		expect(prQuickStatus({ state: "open", ci: "passing", mergeability: "blocked" }, []).label).toBe("Checks passing");
		expect(prQuickStatus({ state: "open", ci: "unknown", review: "review_required" }, []).label).toBe("Review required");
	});

	it("says checks are starting on a PR whose checks are still to come", () => {
		const status = prQuickStatus({ state: "open", ci: "unknown" }, [], "unknown", true);
		expect(status.label).toBe("Checks starting");
		expect(status.starting).toBe(true);
		// Readable, not the passive grey of a settled "Open".
		expect(status.className).toBe("text-muted-foreground");
		expect(status.dotClassName).toBeUndefined();
		// The sidebar's PR tab has the summary and no session facts.
		expect(prQuickStatus({ state: "open" }, [], "unknown", true).label).toBe("Checks starting");
	});

	it("keeps a plain Open when no checks are expected, and never calls a settled state starting", () => {
		const open = prQuickStatus({ state: "open", ci: "unknown" }, [], "unknown");
		expect(open.label).toBe("Open");
		expect(open.starting).toBeUndefined();
		expect(prQuickStatus({ state: "merged", ci: "unknown" }, [], "unknown", true).label).toBe("Merged");
		expect(prQuickStatus({ state: "draft", ci: "unknown" }, [], "unknown", true).label).toBe("Draft");
		expect(prQuickStatus({ state: "open", ci: "unknown", mergeability: "conflicting" }, [], "unknown", true).label).toBe("Merge conflict");
		expect(prQuickStatus({ state: "open", ci: "pending" }, [], "pending", true).label).toBe("Checks running");
	});
});

describe("prAwaitingChecks", () => {
	const at = Date.parse("2026-11-23T08:15:00Z");
	const pr = (overrides: Partial<SessionPRSummary> = {}) => ({
		updatedAt: "2026-11-23T08:15:00Z",
		detailsObservedAt: "2026-11-23T08:15:05Z",
		ci: { state: "unknown", autoInjectCI: false, failingChecks: [], checks: [] },
		...overrides,
	}) as unknown as SessionPRSummary;

	it("holds from the PR's last change until it settles as having no checks", () => {
		expect(prAwaitingChecks(pr(), at + 1_000)).toBe(true);
		expect(prAwaitingChecks(pr(), at + PR_NO_CHECKS_SETTLE_MS - 1)).toBe(true);
		expect(prAwaitingChecks(pr(), at + PR_NO_CHECKS_SETTLE_MS)).toBe(false);
		expect(prHasNoChecks(pr(), at + PR_NO_CHECKS_SETTLE_MS)).toBe(true);
	});

	it("needs loaded details that list no checks", () => {
		expect(prAwaitingChecks(pr({ detailsObservedAt: undefined }), at + 1_000)).toBe(false);
		expect(prAwaitingChecks(pr({ ci: { state: "pending", autoInjectCI: false, failingChecks: [], checks: [] } } as Partial<SessionPRSummary>), at + 1_000)).toBe(false);
		expect(prAwaitingChecks(pr({ ci: { state: "unknown", autoInjectCI: false, failingChecks: [], checks: [{ name: "build", status: "queued" }] } } as unknown as Partial<SessionPRSummary>), at + 1_000)).toBe(false);
	});
});

describe("prDisplayTitle", () => {
	it("drops a conventional-commit prefix and capitalizes the rest", () => {
		expect(prDisplayTitle("feat(pr): count checks in Quick Details")).toBe("Count checks in Quick Details");
		expect(prDisplayTitle("fix!: stop the crash")).toBe("Stop the crash");
		expect(prDisplayTitle("  Add floating quick details panel ")).toBe("Add floating quick details panel");
		expect(prDisplayTitle("feature: not a conventional type")).toBe("feature: not a conventional type");
	});
});

describe("prDetailsStatus", () => {
	it("says nothing once details are stored", () => {
		expect(prDetailsStatus(summary({ detailsObservedAt: "2026-06-16T00:00:00Z" }), { failed: true })).toBeUndefined();
	});

	// The local daemon and the AO Cloud control plane both read details from GitHub.
	it("waits for a GitHub PR's details, and says so once their reads failed", () => {
		expect(prDetailsStatus(summary())).toBe("pending");
		expect(prDetailsStatus(summary(), { failed: true })).toBe("unavailable");
	});

	it("does not wait for another provider's details", () => {
		expect(prDetailsStatus(summary({ provider: "gitlab" }))).toBe("unsupported");
	});

	it("names a sentence for every status", () => {
		expect(prDetailsStatusMessage).toEqual({
			pending: "pr.description.pending",
			unavailable: "pr.description.unavailable",
			unsupported: "pr.description.unsupported",
		});
	});
});
