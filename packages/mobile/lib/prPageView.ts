import { checkToneKey, listedChecks, prChecksUrl, sortedChecks } from "../../shared/pr/pr-readiness";
import type { PRCheck, PRStateAction, SessionPRSummary } from "./api";
import { fileRoute, filesRoute } from "./files/navigation";
import { selectionParams, type FilesSelection } from "./files/selection";
import { relativeTime } from "./notificationView";
import type { MergeReadiness, MergeTone } from "./prMerge";

// What the PR page shows, worked out from the PR's facts: desktop's PR tab
// (frontend/src/renderer/components/PRTabPane.tsx) is the reference for what
// is shown and what is left out.

/** Desktop's state menu: what each state can change to. A merged PR is final. */
export function prStateActions(state: SessionPRSummary["state"]): PRStateAction[] {
	switch (state) {
		case "open": return ["draft", "close"];
		case "draft": return ["ready", "close"];
		case "closed": return ["reopen"];
		default: return [];
	}
}

export const prStateActionLabel: Record<PRStateAction, string> = {
	draft: "Convert to draft",
	ready: "Ready for review",
	close: "Close pull request",
	reopen: "Reopen pull request",
};

export const prStateLabel: Record<SessionPRSummary["state"], string> = {
	open: "Open",
	draft: "Draft",
	closed: "Closed",
	merged: "Merged",
};

/** The header's facts after the title: who opened it, how long ago, and how many commits. */
export function prHeaderMeta(pr: Pick<SessionPRSummary, "author" | "createdAt" | "commitCount">, now: number): string[] {
	const parts: string[] = [];
	const author = pr.author?.replace(/^@/, "");
	if (author) parts.push(author);
	const age = pr.createdAt ? relativeTime(pr.createdAt, now) : "";
	if (age) parts.push(age);
	if (pr.commitCount && pr.commitCount > 0) parts.push(`${pr.commitCount} ${pr.commitCount === 1 ? "commit" : "commits"}`);
	return parts;
}

/** Checks named in the list before the rest become a link to the provider's checks page. */
export const PR_CHECKS_SHOWN = 8;

export type PRChecksView = {
	/** Only when every check is known: passed, failed and running, skipped ones left out. */
	/** `other`: cancelled and unknown checks, drawn muted so they never read as passing. */
	bar?: { passed: number; failed: number; running: number; other: number; total: number };
	/** "5/8 passed", beside the bar. */
	note?: string;
	/** Failed and cancelled checks, failures first, at most PR_CHECKS_SHOWN. */
	named: PRCheck[];
	more?: { count: number; url?: string };
	/** The summary lists only failures (Cloud), so the list says so. */
	failingOnly: boolean;
};

export function prChecksView(pr: SessionPRSummary): PRChecksView {
	const listed = listedChecks(pr);
	const settled = listed.checks.filter((check) => check.status !== "skipped");
	const named = sortedChecks(listed.checks.filter((check) => check.status === "failed" || check.status === "cancelled"));
	const hidden = named.length - PR_CHECKS_SHOWN;
	const view: PRChecksView = {
		named: named.slice(0, PR_CHECKS_SHOWN),
		more: hidden > 0 ? { count: hidden, url: prChecksUrl(pr) } : undefined,
		failingOnly: !listed.complete,
	};
	if (listed.complete && settled.length > 0) {
		const count = (key: "passed" | "failed" | "running") => settled.filter((check) => checkToneKey[check.status] === key).length;
		const passed = count("passed"), failed = count("failed"), running = count("running");
		view.bar = { passed, failed, running, other: settled.length - passed - failed - running, total: settled.length };
		view.note = `${view.bar.passed}/${view.bar.total} passed`;
	}
	return view;
}

/**
 * The merge status line above the checks: "Draft" for a draft, then as
 * desktop's PR tab draws it, nothing once the PR is merged or closed, or while
 * GitHub hasn't said whether an open PR can merge.
 */
export function prMergeLine(pr: SessionPRSummary, readiness: MergeReadiness): { label: string; tone: MergeTone } | undefined {
	if (pr.state === "draft") return { label: readiness.label, tone: readiness.tone };
	if (pr.state !== "open") return undefined;
	if (pr.mergeQueue) return { label: readiness.label, tone: readiness.tone };
	if (pr.mergeability.state === "unknown") return undefined;
	return { label: readiness.label, tone: readiness.tone };
}

/** Desktop's prDetailsStatus: whether the PR's details are in, coming, or not to be had here. */
export type PRDetailsState = "loaded" | "pending" | "unavailable" | "unsupported";

export function prDetailsState(pr: Pick<SessionPRSummary, "detailsObservedAt" | "provider">, options: { cloud: boolean; failed?: boolean }): PRDetailsState {
	if (pr.detailsObservedAt) return "loaded";
	if (options.failed) return "unavailable";
	return pr.provider === "github" && !options.cloud ? "pending" : "unsupported";
}

export const prDetailsMessage: Record<Exclude<PRDetailsState, "loaded">, string> = {
	pending: "Details load on the next sync.",
	unavailable: "Couldn't load this PR's details.",
	unsupported: "Not available for this pull request yet.",
};

export type PRSection = "overview" | "comments";

export function prSectionLabel(section: PRSection, comments: number): string {
	if (section === "overview") return "Overview";
	return comments > 0 ? `Comments ${comments}` : "Comments";
}

export function prFilesSelection(pr: Pick<SessionPRSummary, "number" | "url" | "sourceBranch">): FilesSelection {
	return { branch: { kind: "pull_request", number: pr.number, url: pr.url, branch: pr.sourceBranch }, changes: { kind: "all" } };
}

/** The Files screen pinned to the PR: its changed files against its base, as desktop's Files tab. */
export function prFilesRoute(sessionId: string, pr: Pick<SessionPRSummary, "number" | "url" | "sourceBranch">, hostId?: string) {
	const route = filesRoute(sessionId, hostId, `PR #${pr.number}`);
	return { ...route, params: { ...route.params, ...selectionParams(prFilesSelection(pr)) } };
}

/** One of the PR's files, on its diff against the PR's base, or the whole file at a cited line. */
export function prFileRoute(sessionId: string, pr: Pick<SessionPRSummary, "number" | "url" | "sourceBranch">, path: string, hostId?: string, line?: number) {
	const route = fileRoute(sessionId, path, hostId, undefined, line);
	return { ...route, params: { ...route.params, ...selectionParams(prFilesSelection(pr)) } };
}
