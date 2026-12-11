import type { FileDiffMetadata } from "@pierre/diffs";
import type { SessionPRSummary } from "../hooks/useSessionScmSummary";
import type { ReviewTarget } from "../hooks/useSessionWorkspaceFiles";

export type PRThread = NonNullable<SessionPRSummary["threads"]>[number];
/** A review thread and the PR it is on. */
export type DiffThread = { key: string; pr: SessionPRSummary; thread: PRThread };
export type DiffSide = "additions" | "deletions";

/**
 * The commit whose files the review shows as the new side, when it is exactly
 * one commit. The worktree's scopes show uncommitted text and a hand-picked set
 * of commits may show none's, so neither has one.
 */
export function shownCommit(target: ReviewTarget, checkedOutHead: string | undefined): string | undefined {
	if (target.changes.kind !== "commits") return undefined;
	if (target.changes.shas.length === 1) return target.changes.shas[0];
	if (target.changes.shas.length > 1) return undefined;
	if (target.branch.kind === "checked_out") return checkedOutHead;
	return target.view?.expectedTipSha ?? (target.source?.kind === "snapshot" ? target.source.view?.expectedTipSha : undefined) ?? target.branch.tipSha;
}

/**
 * The review threads that belong to the code on screen. A thread's line counts
 * in its PR's head commit, so a PR whose head is any other commit contributes
 * none: its comments would sit beside the wrong code. GitLab keeps a note's
 * line from when it was written, so its notes stay in the Comments tab.
 */
export function threadsForCommit(prs: readonly SessionPRSummary[], commit: string | undefined): DiffThread[] {
	if (!commit) return [];
	return prs
		.filter((pr) => pr.provider === "github" && pr.headSha === commit)
		.flatMap((pr) => (pr.threads ?? [])
			.filter((thread) => thread.path && thread.comments.length > 0)
			.map((thread) => ({ key: `${pr.url}#${thread.id}`, pr, thread })));
}

/** Every open thread of the PRs this session can show, for the count and the jump list. */
export function openThreads(prs: readonly SessionPRSummary[]): DiffThread[] {
	return prs
		.filter((pr) => pr.provider === "github" && (pr.state === "open" || pr.state === "draft"))
		.flatMap((pr) => (pr.threads ?? [])
			.filter((thread) => !thread.resolved && thread.comments.length > 0)
			.map((thread) => ({ key: `${pr.url}#${thread.id}`, pr, thread })));
}

export const threadSide = (thread: PRThread): DiffSide => (thread.side === "LEFT" ? "deletions" : "additions");

/**
 * Whether the diff draws the thread's line. A comment on a deleted line needs
 * that line deleted here too: the session can compare against another base
 * than the PR does, and then old-file line numbers differ.
 */
export function threadLineShown(thread: PRThread, diff: FileDiffMetadata): boolean {
	const line = thread.line;
	if (!line) return false;
	for (const hunk of diff.hunks) {
		if (threadSide(thread) === "additions") {
			if (line >= hunk.additionStart && line < hunk.additionStart + hunk.additionCount) return true;
			continue;
		}
		let oldLine = hunk.deletionStart;
		for (const part of hunk.hunkContent) {
			if (part.type === "context") {
				oldLine += part.lines;
				continue;
			}
			if (line >= oldLine && line < oldLine + part.deletions) return true;
			oldLine += part.deletions;
		}
	}
	return false;
}

/**
 * Where the thread's line sits from the top of the file's diff, for ordering
 * threads. Old and new line numbers don't compare, so a deleted line counts at
 * the new line its change starts on, just before that change's added lines.
 */
export function threadRowOrder(thread: PRThread, diff: FileDiffMetadata | undefined): number {
	const line = thread.line ?? 0;
	if (!diff || threadSide(thread) === "additions") return line * 2 + 1;
	for (const hunk of diff.hunks) {
		let oldLine = hunk.deletionStart;
		let newLine = hunk.additionStart;
		for (const part of hunk.hunkContent) {
			if (part.type === "context") {
				oldLine += part.lines;
				newLine += part.lines;
				continue;
			}
			if (line >= oldLine && line < oldLine + part.deletions) return newLine * 2;
			oldLine += part.deletions;
			newLine += part.additions;
		}
	}
	return line * 2;
}

export function threadLocation(thread: PRThread): string {
	return thread.path ? `${thread.path}${thread.line ? `:${thread.line}` : ""}` : "";
}

/**
 * A thread's words on one line, for its folded row and the open-comments list:
 * no HTML comments or tags (bots hide metadata in them), images, code blocks or
 * markdown marks.
 */
export function threadExcerpt(body: string): string {
	return body
		.replace(/<!--[\s\S]*?(-->|$)/g, "")
		.replace(/```[\s\S]*?(```|$)/g, " ")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
		.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/<[^>]+>/g, " ")
		.replace(/[*_`>#]+/g, "")
		.replace(/\s+/g, " ")
		.trim();
}
