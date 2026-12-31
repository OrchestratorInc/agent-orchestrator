// Presentation rules for pull requests. Pure — no React Native or Expo imports
// — so the wording, severity and ordering are unit-testable, the same split as
// pushStatus.ts / push.ts.
//
// The vocabulary deliberately mirrors the desktop app's
// frontend/src/renderer/lib/pr-display.ts, so the same PR state is described
// with the same word and the same severity colour on both surfaces. Where the
// two could drift, prefer whatever desktop already says.
// `import type` only: pulling a value out of ./api would chain through
// ./config into AsyncStorage and react-native, and this module must stay
// importable by a plain unit test.
import type { DashboardPR, DashboardSession, PRCheck, SessionPRSummary } from "./api";
import { checkToneKey } from "../../shared/pr/pr-readiness";
import { prMergeKey } from "./prMergeTracker";
import type { Theme } from "./theme";

/**
 * Every PR across the given sessions, de-duplicated.
 *
 * Lives here rather than in api.ts so it can be unit-tested — api.ts chains
 * through config.ts into AsyncStorage and react-native.
 *
 * The key is the PROJECT plus the number, not owner/repo. The board endpoint
 * never populates `owner` or `repo` (see `mapPR`), so the old
 * `${owner}/${repo}#${number}` key collapsed to "/#12" for every PR, and two
 * projects that each had a PR #12 silently dropped one of them. Deduping still
 * matters: several sessions in one project can point at the same PR.
 */
export function collectPRs<T extends DashboardSession>(sessions: T[]): { pr: DashboardPR; session: T }[] {
	const seen = new Set<string>();
	const out: { pr: DashboardPR; session: T }[] = [];
	for (const s of sessions) {
		const list = s.prs && s.prs.length ? s.prs : s.pr ? [s.pr] : [];
		for (const pr of list) {
			// Real GitHub/GitLab PR numbers are >= 1; 0/missing signals a placeholder.
			if (!pr || !pr.number || pr.number <= 0) continue;
			const key = `${pr.owner ?? ""}/${pr.repo ?? ""}@${s.projectId}#${pr.number}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push({ pr, session: s });
		}
	}
	return out;
}

export type Tone = "neutral" | "passive" | "success" | "warning" | "error" | "merged";

export function toneColor(t: Theme, tone: Tone): string {
	switch (tone) {
		case "success":
			return t.green;
		case "merged":
			return t.purple;
		case "warning":
			return t.orange;
		case "error":
			return t.red;
		case "passive":
			return t.textTertiary;
		default:
			return t.textSecondary;
	}
}

/**
 * The PR's own title when the daemon supplied one, else the caller's fallback
 * (in practice `sessionTitle(session)`).
 *
 * The list endpoint (`GET /sessions`) does not carry PR titles, so without this
 * every card in the tab reads "Pull request #N" and they are indistinguishable.
 * Desktop solves it the same way — see `sessionPRFactToSummary`, which backfills
 * `title` from the session.
 */
export function prTitle(pr: DashboardPR, fallback?: string | null): string {
	const own = pr.title?.trim();
	if (own) return own;
	const backfill = fallback?.trim();
	if (backfill) return backfill;
	return `Pull request #${pr.number}`;
}

export type PRLifecycle = "draft" | "open" | "merged" | "closed";
export type PRListFilter = "open" | "merged" | "all";
export type PRListItem = { pr: DashboardPR; session: DashboardSession };
export type PRListSectionKey = "ready" | "attention" | "review" | "draft" | "merged" | "closed";
export type PRListSection<T extends PRListItem = PRListItem> = { key: PRListSectionKey; label: string; data: T[] };

/** Lifecycle state, reading `isDraft` — which the card has never rendered. */
export function prLifecycle(pr: DashboardPR): PRLifecycle {
	if (pr.state === "merged") return "merged";
	if (pr.state === "closed") return "closed";
	// `mapPR` folds the wire's "draft" into state:"open" and records it here, so
	// the flag is the only place draft survives.
	return pr.isDraft ? "draft" : "open";
}

function prListSectionKey(pr: DashboardPR): PRListSectionKey {
	const life = prLifecycle(pr);
	if (life === "merged" || life === "closed" || life === "draft") return life;
	if (pr.mergeability?.mergeable && pr.reviewDecision === "approved") return "ready";
	if (pr.ciStatus === "failing" || pr.reviewDecision === "changes_requested" || !!pr.unresolvedThreads) {
		return "attention";
	}
	return "review";
}

const PR_LIST_SECTIONS: readonly { key: PRListSectionKey; label: string }[] = [
	{ key: "ready", label: "Ready to merge" },
	{ key: "attention", label: "Needs attention" },
	{ key: "review", label: "In review" },
	{ key: "draft", label: "Drafts" },
	{ key: "merged", label: "Merged" },
	{ key: "closed", label: "Closed" },
];

export function prListSections<T extends PRListItem>(items: T[], filter: PRListFilter): PRListSection<T>[] {
	const allowed = (key: PRListSectionKey) => {
		if (filter === "open") return key !== "merged" && key !== "closed";
		if (filter === "merged") return key === "merged";
		return true;
	};

	return PR_LIST_SECTIONS.flatMap(({ key, label }) => {
		if (!allowed(key)) return [];
		const data = items
			.filter(({ pr }) => prListSectionKey(pr) === key)
			.sort((a, b) => b.pr.number - a.pr.number);
		return data.length ? [{ key, label, data }] : [];
	});
}

/** The PR list's filters, in the order its segmented control shows them. */
export const prListFilters = ["open", "merged", "all"] as const satisfies readonly PRListFilter[];

/**
 * Whether a pull request in this lifecycle belongs under the filter. Drafts are
 * open pull requests, so they count under Open even though the row labels them
 * "draft".
 */
export function prInFilter(filter: PRListFilter, life: PRLifecycle): boolean {
	if (filter === "all") return true;
	if (filter === "open") return life === "open" || life === "draft";
	return life === "merged";
}

/** How many pull requests each filter holds. */
export function prFilterCounts(items: readonly PRListItem[]): Record<PRListFilter, number> {
	const counts: Record<PRListFilter, number> = { open: 0, merged: 0, all: 0 };
	for (const { pr } of items) {
		const life = prLifecycle(pr);
		for (const filter of prListFilters) if (prInFilter(filter, life)) counts[filter] += 1;
	}
	return counts;
}

const PR_FILTER_TITLES: Record<PRListFilter, string> = { open: "Open", merged: "Merged", all: "All" };

/** A filter's segment, named with its count: "Open 4". */
export function prFilterLabel(filter: PRListFilter, count: number): string {
	return `${PR_FILTER_TITLES[filter]} ${count}`;
}

/**
 * Colours for a lifecycle already known. The rich summary reports `draft`
 * directly, so it doesn't need the `isDraft` reconstruction `prLifecycle` does.
 */
export function stateVisualOf(t: Theme, life: PRLifecycle): { label: PRLifecycle; color: string; tint: string } {
	switch (life) {
		case "merged":
			return { label: "merged", color: t.purple, tint: t.tintPurple };
		case "closed":
			return { label: "closed", color: t.red, tint: t.tintRed };
		case "draft":
			return { label: "draft", color: t.textTertiary, tint: t.bgSubtle };
		default:
			return { label: "open", color: t.green, tint: t.tintGreen };
	}
}

/** Humanised merge blocker, matching desktop's mergeReasonLabel. */
export function mergeReasonLabel(reason: string): string {
	switch (reason) {
		case "behind_base":
			return "branch behind base";
		case "ci_failing":
			return "CI failing";
		case "changes_requested":
			return "changes requested";
		case "review_required":
			return "review required";
		case "blocked_by_provider":
			return "provider blocked";
		default:
			return reason.replaceAll("_", " ");
	}
}

const CONVENTIONAL_TITLE = /^(?:feat|fix|chore|docs|refactor|perf|test|build|ci|style|revert)(?:\(([^)]+)\))?!?:\s+(\S.*)$/i;

/**
 * A list row's title: a conventional-commit prefix ("fix(mobile): …") comes
 * off, so the title starts with what the pull request does, and its scope is
 * returned for the line under the title.
 */
export function prRowTitle(title: string): { title: string; scope?: string } {
	const trimmed = title.trim();
	const match = CONVENTIONAL_TITLE.exec(trimmed);
	if (!match) return { title: trimmed };
	const rest = match[2];
	return { title: rest.charAt(0).toUpperCase() + rest.slice(1), scope: match[1] };
}

/**
 * A list row's lifecycle, from the board. The summary is fetched once per
 * visit, so a pull request merged while the page is open would keep its open
 * glyph and status under the Merged heading; it stands in only for a board row
 * that carries no state.
 */
export function prRowLifecycle(pr: DashboardPR, summary?: SessionPRSummary): PRLifecycle {
	if (!pr.state && summary?.state) return summary.state;
	return prLifecycle(pr);
}

/**
 * The one status a list row shows, or null when there is nothing to say.
 *
 * Only what needs you, or what you can act on, is said. Waiting for review is
 * every open pull request's normal state, and its section already names it;
 * printed on every row it read as an alarm on all of them. Merged and closed
 * rows sit under a heading that says so.
 *
 * Every fact comes from the board, the same facts `prListSectionKey` places the
 * row with. The board re-polls every few seconds while the summary is fetched
 * once per visit, so a summary fact would leave "Checks running" on a row the
 * board had just moved under Ready to merge. The summary fills in only what the
 * board lacks: how many checks are failing or done, while the board still agrees
 * on their state, and any fact the board row does not carry.
 */
export function prRowStatus(pr: DashboardPR, summary?: SessionPRSummary): PRQuickStatus | null {
	const life = prRowLifecycle(pr, summary);
	if (life === "merged" || life === "closed") return null;

	const queued = queuedStatus(summary);
	if (queued) return queued;
	const ci = pr.ciStatus ?? summary?.ci?.state;
	// The board's "unknown" is an answer, not a gap: the summary derives its
	// state from the same source, so a different one there is only older. A
	// branch behind its base reads "unknown" on the board while a summary from
	// before still says mergeable.
	const merge = pr.mergeability
		? pr.mergeability.state ?? (pr.mergeability.noConflicts === false ? "conflicting" : undefined)
		: summary?.mergeability?.state;
	const review = pr.reviewDecision ?? summary?.review?.decision;
	// Cloud's board rows carry no unresolved-thread count.
	const unresolved = pr.unresolvedThreads !== undefined ? pr.unresolvedThreads > 0 : Boolean(summary?.review?.hasUnresolvedHumanComments);

	const checks = summary && summary.ci?.state === ci ? summary.ci : undefined;
	const blocking = prBlockingStatus({ ci: ci ?? "unknown", merge, review, threads: unresolved }, checks);
	if (blocking) return blocking;
	// Ready exactly when the row's section says so: prListSectionKey reads the
	// same board flag.
	if (review === "approved") {
		return pr.mergeability?.mergeable === true ? { key: "ready", text: "Ready to merge", tone: "success" } : { key: "passing", text: "Approved", tone: "success" };
	}
	return null;
}

/** Just the parts of the rich summary the card reads, kept structural so this module stays pure. */
export type RichPR = {
	state?: string;
	ci?: { state?: string; failingChecks?: { name: string }[] };
	review?: { decision?: string; hasUnresolvedHumanComments?: boolean };
	mergeability?: { state?: string; reasons?: string[] };
};

/**
 * The card's status line, built from the rich summary: one short atom each for
 * CI, mergeability and review, worst-coloured, omitting whatever the daemon
 * hasn't determined yet.
 *
 * Merged and closed PRs collapse to a single atom — "Merged · CI passing" is
 * noise about a PR nobody can act on.
 */
export function prStatusAtoms(rich: RichPR): { text: string; tone: Tone }[] {
	// Purple, matching the lifecycle badge on the identity line above. This line
	// used to say green — "the status summary slot" — which put the word Merged in
	// a different colour from the badge saying the same thing two lines up, and in
	// the same green the card uses for "Mergeable", a state you can still act on.
	if (rich.state === "merged") return [{ text: "Merged", tone: "merged" }];
	if (rich.state === "closed") return [{ text: "Closed", tone: "passive" }];

	const atoms: { text: string; tone: Tone }[] = [];

	if (rich.ci?.state === "passing") atoms.push({ text: "CI passing", tone: "success" });
	else if (rich.ci?.state === "failing") atoms.push({ text: "CI failing", tone: "error" });
	else if (rich.ci?.state === "pending") atoms.push({ text: "CI running", tone: "neutral" });

	const merge = rich.mergeability?.state;
	if (merge === "mergeable") atoms.push({ text: "Mergeable", tone: "success" });
	else if (merge === "conflicting") atoms.push({ text: "Conflict", tone: "error" });
	else if (merge === "blocked") atoms.push({ text: "Blocked", tone: "warning" });
	else if (merge === "unstable") atoms.push({ text: "Unstable", tone: "warning" });

	const review = rich.review?.decision;
	if (review === "approved") atoms.push({ text: "Approved", tone: "success" });
	else if (review === "changes_requested") atoms.push({ text: "Changes requested", tone: "warning" });
	else if (review === "review_required") atoms.push({ text: "Review pending", tone: "neutral" });
	else if (rich.review?.hasUnresolvedHumanComments) atoms.push({ text: "Unresolved comments", tone: "warning" });

	return atoms;
}

type PRPromptFacts = {
	state: string;
	ci: { state: string };
	mergeability: { state: string };
	review: { decision: string; hasUnresolvedHumanComments: boolean };
};

/**
 * The one lifecycle a PR reads as when both the live PR row and a cached
 * summary are at hand. An ended PR stays ended: the row's merged wins, then its
 * closed, unless this same PR's summary saw it merge; otherwise the summary's
 * richer state (it knows drafts), else the row's. Summaries are found by number,
 * which two repositories can share, so one for another PR is ignored.
 * Its icon and its status both read this, so a merged icon never sits beside
 * "Mergeable".
 */
export function prResolvedLifecycle(pr: DashboardPR, summary?: SessionPRSummary): PRLifecycle {
	const own = prLifecycle(pr);
	if (own === "merged" || !summary || !summarizesPR(summary, pr)) return own;
	return own === "closed" && summary.state !== "merged" ? own : summary.state;
}

function summarizesPR(summary: SessionPRSummary, pr: DashboardPR): boolean {
	const key = prMergeKey(undefined, pr.url);
	return [summary.url, summary.htmlUrl].some((url) => url !== undefined && prMergeKey(undefined, url) === key);
}

function prPromptFacts(pr: DashboardPR, summary?: SessionPRSummary): PRPromptFacts {
	const ci = summary?.ci.state ?? (pr.ciStatus === "none" || !pr.ciStatus ? "unknown" : pr.ciStatus);
	const mergeability = summary?.mergeability.state ?? pr.mergeability?.state ?? (
		pr.mergeability?.mergeable === true
			? "mergeable"
			: pr.mergeability?.noConflicts === false || pr.mergeability?.blockers?.some((reason) => /conflict/i.test(reason))
				? "conflicting"
				: pr.mergeability?.mergeable === false
					? "blocked"
					: "unknown"
	);
	const review = summary?.review.decision ?? (
		pr.reviewDecision === "pending" ? "review_required" : pr.reviewDecision ?? "none"
	);
	return {
		state: prResolvedLifecycle(pr, summary),
		ci: { state: ci },
		mergeability: { state: mergeability },
		review: { decision: review, hasUnresolvedHumanComments: summary?.review.hasUnresolvedHumanComments ?? Boolean(pr.unresolvedThreads) },
	};
}

/** Individual CI, merge and review facts for the composer shortcut. */
export function prReviewPromptStatuses(pr: DashboardPR, summary?: SessionPRSummary): { text: string; tone: Tone }[] {
	const facts = prPromptFacts(pr, summary);
	const atoms = prStatusAtoms(facts);
	if (atoms.length) return atoms;
	return [{ text: facts.state === "draft" ? "Draft" : "Open", tone: "passive" }];
}

/** Which status a PR reads as, so an icon follows the state and not its words. */
export type PRStatusKey = "merged" | "closed" | "draft" | "conflict" | "cancelled" | "failing" | "changes" | "threads" | "running" | "ready" | "passing" | "review" | "queued" | "open";
export type PRQuickStatus = { key: PRStatusKey; text: string; tone: Tone };
type ListedCI = { checks?: readonly PRCheck[]; failingChecks?: readonly unknown[] };

/** In the queue a PR is on its way to merging, whatever a direct merge would say. */
function queuedStatus(summary?: SessionPRSummary): PRQuickStatus | null {
	const entry = summary?.mergeQueue;
	return entry ? { key: "queued", text: "In merge queue", tone: entry.state === "unmergeable" ? "warning" : "neutral" } : null;
}

/** What stands in an open PR's way, or its running checks: desktop's `prQuickStatus` in its order and words. */
function prBlockingStatus(facts: { ci: string; merge?: string; review?: string; threads: boolean }, ci?: ListedCI): PRQuickStatus | null {
	const counts = checkCounts(ci?.checks);
	const total = counts.passed + counts.failed + counts.running;
	const failed = counts.failed || (ci?.checks?.length ? 0 : ci?.failingChecks?.length ?? 0);
	// The provider calls a run with a cancelled check failing; the checks that ran say how it stands.
	const spared = facts.ci === "failing" && counts.cancelled > 0 && failed === 0;
	const state = spared ? (total === 0 ? "cancelled" : counts.running > 0 ? "pending" : "passing") : facts.ci;
	if (facts.merge === "conflicting") return { key: "conflict", text: "Merge conflict", tone: "error" };
	if (state === "cancelled") return { key: "cancelled", text: "Checks cancelled", tone: "neutral" };
	if (state === "failing" || (state === "pending" && failed > 0)) {
		if (failed === 0) return { key: "failing", text: "Checks failing", tone: "error" };
		return { key: "failing", text: counts.running > 0 ? `${failed} failing · ${counts.running} running` : `${failed} failing`, tone: "error" };
	}
	if (facts.review === "changes_requested") return { key: "changes", text: "Changes requested", tone: "warning" };
	// Desktop's short status skips open threads; its PR page names them so.
	if (facts.threads) return { key: "threads", text: "Unresolved threads", tone: "warning" };
	if (state === "pending") return { key: "running", text: total > 0 ? `${counts.passed}/${total} checks passed` : "Checks running", tone: "neutral" };
	return null;
}

function checkCounts(checks: readonly PRCheck[] = []): { passed: number; failed: number; running: number; cancelled: number } {
	const counts = { passed: 0, failed: 0, running: 0, cancelled: 0 };
	for (const { status } of checks) {
		const key = checkToneKey[status];
		if (status === "cancelled") counts.cancelled += 1;
		else if (status === "unknown") counts.running += 1;
		else if (key !== "skipped") counts[key] += 1;
	}
	return counts;
}

/** A PR's one status, in desktop's order, words and tones (its `prQuickStatus`). */
export function prReviewPromptHeadline(pr: DashboardPR, summary?: SessionPRSummary): PRQuickStatus {
	const facts = prPromptFacts(pr, summary);
	if (facts.state === "merged") return { key: "merged", text: "Merged", tone: "merged" };
	if (facts.state === "closed") return { key: "closed", text: "Closed", tone: "error" };
	if (facts.state === "draft") return { key: "draft", text: "Draft", tone: "passive" };
	const queued = queuedStatus(summary);
	if (queued) return queued;
	const blocking = prBlockingStatus({
		ci: facts.ci.state,
		merge: facts.mergeability.state,
		review: facts.review.decision,
		threads: facts.review.hasUnresolvedHumanComments,
	}, summary?.ci);
	if (blocking) return blocking;
	if (facts.mergeability.state === "mergeable") return { key: "ready", text: "Ready to merge", tone: "success" };
	const { passed, failed, running } = checkCounts(summary?.ci.checks);
	if (facts.ci.state !== "unknown" && passed > 0 && failed + running === 0) return { key: "passing", text: `${passed}/${passed} checks passed`, tone: "success" };
	if (facts.ci.state === "passing") return { key: "passing", text: "Checks passing", tone: "success" };
	if (facts.review.decision === "review_required") return { key: "review", text: "Review required", tone: "neutral" };
	return { key: "open", text: "Open", tone: "passive" };
}

// Lifecycle ordering, matching desktop's comparePRDisplaySummaries. Drafts sit
// below open PRs because they are not asking anything of you yet.
const LIFECYCLE_ORDER: Record<PRLifecycle, number> = { open: 0, draft: 1, merged: 2, closed: 3 };

/** Within the open bucket: the ones needing you first, ready-to-merge at the top. */
function openRank(pr: DashboardPR): number {
	if (pr.mergeability?.mergeable && pr.reviewDecision === "approved") return 0;
	if (pr.ciStatus === "failing") return 1;
	if (pr.reviewDecision === "changes_requested" || pr.unresolvedThreads) return 2;
	return 3;
}

/**
 * Sort order for the list. There is none today — PRs appear in whatever order
 * the daemon returned them, so the one you can act on could be anywhere.
 */
export function comparePRs(a: DashboardPR, b: DashboardPR): number {
	const life = LIFECYCLE_ORDER[prLifecycle(a)] - LIFECYCLE_ORDER[prLifecycle(b)];
	if (life !== 0) return life;
	const rank = openRank(a) - openRank(b);
	if (rank !== 0) return rank;
	// Newest first within a bucket.
	return b.number - a.number;
}
