import { prCanMerge, prHasNoChecks, prMergeQueueEntry, prSummaryBlockReason, type PRBlockReason } from "../../shared/pr/pr-readiness";
import type { PRMergeQueueEntry, SessionPRSummary } from "./api";

export type MergeTone = "green" | "purple" | "amber" | "orange" | "red" | "muted";

export type MergeReadiness = {
	canMerge: boolean;
	/** Theme hue by meaning: green mergeable, purple merged, red failing/conflict, amber in review, orange asked of you. */
	tone: MergeTone;
	/** Short status, desktop's wording. */
	label: string;
	/** Why it cannot merge yet, when it cannot. */
	reason?: string;
	/** The first thing stopping it, from the rules desktop uses. */
	blockReason?: PRBlockReason;
};

type MergeFacts = Pick<SessionPRSummary, "state" | "ci" | "mergeability" | "review" | "url" | "headSha"> &
	Partial<Pick<SessionPRSummary, "targetBranch" | "author" | "htmlUrl" | "updatedAt" | "detailsObservedAt" | "mergeQueue" | "requestedReviewers">>;

const blocked: Record<PRBlockReason, { tone: MergeTone; label: string; reason: string }> = {
	draft: { tone: "muted", label: "Draft", reason: "Mark it ready for review to merge." },
	conflict: { tone: "red", label: "Merge conflict", reason: "Merging opens once the conflict with the base branch is resolved." },
	checks: { tone: "red", label: "Checks failing", reason: "Merging opens once the failing checks pass." },
	cancelled: { tone: "muted", label: "Checks cancelled", reason: "A check was cancelled and nothing replaced it. Re-run it to get a result." },
	checking: { tone: "muted", label: "Checks running", reason: "Waiting for checks and mergeability." },
	changes: { tone: "orange", label: "Changes requested", reason: "Merging opens once the requested changes are addressed." },
	review: { tone: "amber", label: "Review required", reason: "Merging opens once a required review approves it." },
	threads: { tone: "orange", label: "Unresolved threads", reason: "Merging opens once the open review threads are resolved." },
};

const queueState: Record<PRMergeQueueEntry["state"], string> = {
	queued: "Waiting in the queue",
	awaiting_checks: "Queue checks running",
	mergeable: "Ready to merge",
	unmergeable: "Failed in the queue",
	locked: "Merging",
};

/**
 * Whether the PR can merge now, and how its state reads, by the rules desktop's
 * PR tab uses (packages/shared/pr/pr-readiness.ts). `now` decides whether a PR
 * nothing checks has been still long enough to merge without checks. The head
 * sha is required because the merge is fenced to it.
 */
export function mergeReadiness(pr: MergeFacts, now = Date.now()): MergeReadiness {
	const into = pr.targetBranch ? ` into ${pr.targetBranch}` : "";
	if (pr.state === "merged") return { canMerge: false, tone: "purple", label: "Merged", reason: `This pull request was merged${into}.` };
	if (pr.state === "closed") return { canMerge: false, tone: "muted", label: "Closed", reason: "This pull request was closed without merging." };
	const facts = { ...pr, author: pr.author ?? "" };
	const queued = prMergeQueueEntry(facts);
	if (queued) {
		const label = queued.position > 0 ? `Queued · #${queued.position}` : "Queued";
		return { canMerge: false, tone: "muted", label, reason: queueState[queued.state] ?? queueState.queued };
	}
	const blockReason = prSummaryBlockReason(facts, now);
	if (blockReason) return { canMerge: false, ...blocked[blockReason], blockReason };
	if (!prCanMerge(facts, { noChecks: prHasNoChecks(facts, now) })) {
		return { canMerge: false, tone: "orange", label: "Merge blocked", reason: "GitHub doesn't allow merging this pull request yet." };
	}
	if (!pr.url || !pr.headSha) return { canMerge: false, ...blocked.checking, blockReason: "checking" };
	return { canMerge: true, tone: "green", label: "Ready to merge", reason: "No merge conflict, checks are passing, and the review requirement is satisfied." };
}
