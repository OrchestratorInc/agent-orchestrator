// What a pull request needs before it can merge, and how its checks and
// reviewers read, worked out from the PR facts alone. Desktop's PR tab and the
// phone's PR page both use these rules, so the two never disagree about
// whether a PR can merge. Pure functions only: no copy, no app types.

export type PRCheckStatus = "unknown" | "queued" | "in_progress" | "passed" | "failed" | "skipped" | "cancelled";
export type PRCheck = { name: string; status: PRCheckStatus; url?: string };

export type PRMergeQueueFacts = {
	state: "queued" | "awaiting_checks" | "mergeable" | "unmergeable" | "locked";
	position: number;
	enqueuedAt?: string | null;
	estimatedSecondsToMerge?: number | null;
};

export type PRReviewFacts = {
	reviewerId: string;
	verdict: string;
	submittedAt: string;
	isBot?: boolean;
};

/**
 * The facts these rules read. Desktop's and the phone's SessionPRSummary both
 * fit it; a phone talking to an older daemon or to Cloud may lack the optional
 * ones, and every rule treats a missing fact as not known yet.
 */
export type PRFacts = {
	state: "draft" | "open" | "merged" | "closed";
	url: string;
	htmlUrl?: string;
	author: string;
	updatedAt?: string;
	detailsObservedAt?: string | null;
	ci: {
		state: "unknown" | "pending" | "passing" | "failing";
		checks?: PRCheck[];
		// The phone's older wire type keeps status loose; anything unfamiliar reads as failed.
		failingChecks: { name: string; status?: string; url?: string }[];
	};
	mergeability: { state: "unknown" | "mergeable" | "conflicting" | "blocked" | "unstable"; prUrl?: string };
	review: {
		decision: "none" | "approved" | "changes_requested" | "review_required";
		hasUnresolvedHumanComments: boolean;
		reviews?: PRReviewFacts[];
	};
	requestedReviewers?: { login: string }[];
	mergeQueue?: PRMergeQueueFacts | null;
};

/** Why a PR can't merge, most fundamental first. */
export type PRBlockReason = "draft" | "conflict" | "checks" | "cancelled" | "checking" | "changes" | "review" | "threads";

/**
 * The first thing stopping these facts merging; undefined when none is known.
 * `noChecks` says CI "unknown" means the PR has no checks, not checks unread.
 */
export function prBlockReason(facts: { state: string; ci: string; mergeability: string; review: string; threads?: boolean; cancelled?: boolean; noChecks?: boolean }): PRBlockReason | undefined {
	if (facts.state === "draft") return "draft";
	if (facts.mergeability === "conflicting") return "conflict";
	if (facts.ci === "failing") return "checks";
	// A cancelled run with no replacement is settled: it needs a re-run, not a wait.
	if (facts.cancelled) return "cancelled";
	if (facts.ci === "pending" || (facts.ci === "unknown" && !facts.noChecks) || facts.mergeability === "unknown") return "checking";
	if (facts.review === "changes_requested") return "changes";
	if (facts.review === "review_required") return "review";
	if (facts.threads) return "threads";
	return undefined;
}

export function prSummaryBlockReason(pr: PRFacts, now = Date.now()): PRBlockReason | undefined {
	return prBlockReason({
		state: pr.state,
		ci: pr.ci.state,
		mergeability: pr.mergeability.state,
		review: pr.review.decision,
		threads: pr.review.hasUnresolvedHumanComments,
		cancelled: ciCancelled(pr),
		noChecks: prHasNoChecks(pr, now),
	});
}

/**
 * How long after a PR last changed its checks get to start before "no checks
 * reported" means nothing checks it. The daemon waits as long from the push
 * (its noChecksSettle) before it lets such a PR merge; the PR changes as the
 * daemon sees the push, so waiting from that never shows a Merge it refuses.
 */
export const PR_NO_CHECKS_SETTLE_MS = 2 * 60_000;

/**
 * Whether a PR's loaded details show no checks at all, settled. GitHub reports
 * no status rollup for a commit nothing checks, which reaches here as CI
 * "unknown", the same as checks not read yet. Only details that have loaded
 * and list no checks tell the two apart, and only once the PR has been still
 * for PR_NO_CHECKS_SETTLE_MS: a commit pushed seconds ago has no rollup either.
 */
export function prHasNoChecks(pr: PRFacts, now = Date.now()): boolean {
	const settlesAt = noChecksSettlesAt(pr);
	return settlesAt !== undefined && now >= settlesAt;
}

/**
 * Whether a PR's loaded details list no checks yet and it changed too recently
 * to say nothing checks it: just opened or pushed to, its checks are starting.
 */
export function prAwaitingChecks(pr: PRFacts, now = Date.now()): boolean {
	const settlesAt = noChecksSettlesAt(pr);
	return settlesAt !== undefined && now < settlesAt;
}

/** When a PR with an empty rollup counts as having no checks, if it has one. */
export function noChecksSettlesAt(pr: PRFacts): number | undefined {
	if (pr.ci.state !== "unknown" || !pr.detailsObservedAt || (pr.ci.checks ?? []).length > 0 || pr.ci.failingChecks.length > 0) return undefined;
	const changedAt = Date.parse(pr.updatedAt ?? "");
	return Number.isNaN(changedAt) ? undefined : changedAt + PR_NO_CHECKS_SETTLE_MS;
}

// A run cancelled with no replacement: the backend reports unknown and lists the
// cancelled checks. It is settled, so it must not read as still loading.
export function ciCancelled(pr: PRFacts): boolean {
	return pr.ci.state === "unknown" && pr.ci.failingChecks.some((check) => check.status === "cancelled");
}

function reviewAllowsMerge(decision: PRFacts["review"]["decision"]): boolean {
	return decision === "approved" || decision === "none";
}

/**
 * Whether the PR can merge now. `noChecks` (see prHasNoChecks) lets a PR that
 * nothing checks merge on mergeability and review alone; leaving it unset
 * keeps waiting for checks.
 */
export function prCanMerge(pr: PRFacts, options: { noChecks?: boolean } = {}): boolean {
	return (
		pr.state === "open" &&
		// A queued PR is already on its way; merging it again can only be refused.
		!pr.mergeQueue &&
		(pr.ci.state === "passing" || (pr.ci.state === "unknown" && options.noChecks === true)) &&
		pr.mergeability.state === "mergeable" &&
		reviewAllowsMerge(pr.review.decision) &&
		!pr.review.hasUnresolvedHumanComments
	);
}

/** The PR's place in its base branch's merge queue; only an open PR has one. */
export function prMergeQueueEntry<T extends PRFacts>(pr: T): NonNullable<T["mergeQueue"]> | undefined {
	return pr.state === "open" ? (pr.mergeQueue as NonNullable<T["mergeQueue"]> | null | undefined) ?? undefined : undefined;
}

export type PRReviewer = { login: string; bot?: boolean; status: "pending" | "approved" | "changes_requested" | "commented" };

/**
 * Who a PR's review rests with, as a PR page's sidebar lists them: the people
 * asked (waiting on them, even if they reviewed before being asked again), then
 * those who reviewed, each by their latest verdict. A plain comment doesn't
 * replace a verdict, and the author's own comments aren't a review.
 */
export function prReviewers(pr: PRFacts): PRReviewer[] {
	const reviewers = new Map<string, PRReviewer>();
	const author = pr.author.replace(/^@/, "").toLowerCase();
	const reviews = [...(pr.review.reviews ?? [])].sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
	for (const review of reviews) {
		if (review.reviewerId.toLowerCase() === author) continue;
		const verdict = review.verdict === "approved" || review.verdict === "changes_requested" ? review.verdict : undefined;
		const status = verdict ?? reviewers.get(review.reviewerId)?.status ?? "commented";
		reviewers.set(review.reviewerId, { login: review.reviewerId, bot: review.isBot, status });
	}
	// A re-request marks them pending again but keeps who they are: a bot stays a bot.
	for (const { login } of pr.requestedReviewers ?? []) reviewers.set(login, { login, bot: reviewers.get(login)?.bot, status: "pending" });
	return [...reviewers.values()].sort((a, b) => Number(a.status === "pending") - Number(b.status === "pending"));
}

/**
 * The PR's canonical GitHub page, `https://github.com/owner/repo/pull/N`, from
 * whichever of its URLs points at it (a files or issue link included).
 */
function githubPullUrl(pr: PRFacts): string | undefined {
	for (const raw of [pr.htmlUrl, pr.mergeability.prUrl, pr.url]) {
		if (!raw) continue;
		try {
			const url = new URL(raw);
			if (url.hostname.toLowerCase() !== "github.com") return undefined;
			const match = url.pathname.match(/^(\/[^/]+\/[^/]+)\/(?:pull|issues)\/(\d+)(?:\/.*)?$/);
			return match ? `${url.origin}${match[1]}/pull/${match[2]}` : undefined;
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/** GitHub's checks page for the PR; undefined off GitHub. */
export function prChecksUrl(pr: PRFacts): string | undefined {
	const page = githubPullUrl(pr);
	return page ? `${page}/checks` : undefined;
}

// Failures first, then what is still running, then the settled rest.
export const checkOrder: Record<PRCheckStatus, number> = {
	failed: 0,
	cancelled: 1,
	in_progress: 2,
	queued: 3,
	unknown: 4,
	passed: 5,
	skipped: 6,
};

/** How a check's status reads: a cancelled run is settled and counts with the skipped ones. */
export const checkToneKey: Record<PRCheckStatus, "failed" | "running" | "passed" | "skipped"> = {
	failed: "failed",
	cancelled: "skipped",
	in_progress: "running",
	queued: "running",
	unknown: "skipped",
	passed: "passed",
	skipped: "skipped",
};

export function sortedChecks<T extends PRCheck>(checks: readonly T[]): T[] {
	return [...checks].sort((a, b) =>
		checkOrder[a.status] - checkOrder[b.status] || a.name.localeCompare(b.name) || (a.url ?? "").localeCompare(b.url ?? ""));
}

function checkStatus(status: string | undefined): PRCheckStatus {
	return status !== undefined && status in checkOrder ? (status as PRCheckStatus) : "failed";
}

/**
 * The checks a PR can name: every check when the daemon lists them, otherwise
 * the failures the summary carries. A cloud PR's summary lists only its
 * failures, so `complete` is false there and the list says so. The failures
 * count whatever CI's state: a cancelled run with no replacement leaves CI
 * "unknown" and is listed there.
 */
export function listedChecks(pr: PRFacts): { checks: PRCheck[]; complete: boolean } {
	const all = pr.ci.checks ?? [];
	if (all.length > 0) return { checks: all, complete: true };
	const failing = pr.ci.failingChecks;
	return { checks: failing.map((check) => ({ name: check.name, status: checkStatus(check.status), url: check.url })), complete: failing.length === 0 };
}

/**
 * Row keys for a list of checks, in order. Two workflows can run a job with the
 * same name, so a key is the name and run URL; only an exact repeat of both gets
 * a count. Keys don't hold a row's position, so a reorder moves rows rather than
 * remounting them, and a focused link keeps its focus.
 */
export function checkKeys(checks: readonly PRCheck[]): string[] {
	const seen = new Map<string, number>();
	return checks.map((check) => {
		const identity = `${check.name}\u0000${check.url ?? ""}`;
		const repeat = seen.get(identity) ?? 0;
		seen.set(identity, repeat + 1);
		return repeat === 0 ? identity : `${identity}\u0000${repeat}`;
	});
}
