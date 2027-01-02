/**
 * The pull request events AO reports into a session's chat (failing CI, review
 * comments, a changes-requested review, merge conflicts), as the desktop and
 * mobile timelines draw them.
 *
 * Local sessions carry them only as AO's message text, which each app reads.
 * AO Cloud sends the event itself with the message (the Cloud contract's
 * ChatAutomation): `cloudPullRequestAutomation` reads that.
 */

// `repository` is owner/name on the forge, when AO says it (AO Cloud does).
export type PullRequestRef = { number: number; title?: string; url?: string; repository?: string };
export type FailedCheck = { name: string; url?: string; log?: string };
export type ReviewComment = { path?: string; line?: number; author: string; body: string };

/** What a PR watch reports that asks for no fix. */
export type PullRequestState = "ciPassed" | "noChecks" | "approved" | "readyToMerge" | "newCommits" | "merged" | "closed" | "superseded";

export type PullRequestAutomation = (
	// `unlisted` counts the failing checks a watch did not name.
	| { kind: "ciFailing"; pr: PullRequestRef; checks: FailedCheck[]; unlisted?: number }
	// `at` is when the event happened on the forge; absent when AO does not know it.
	// `unread` is what a watch says of comments whose text it does not carry.
	| { kind: "reviewComments"; pr: PullRequestRef; comments: ReviewComment[]; unread?: { count: number; authors: string[] }; at?: string }
	// `authors` replaces `author` in a watch's report, and is empty when it names nobody.
	| { kind: "changesRequested"; pr: PullRequestRef; author?: string; authors?: string[]; body: string; at?: string }
	| { kind: "mergeConflict"; pr: PullRequestRef }
	| { kind: "pullRequestUpdate"; pr: PullRequestRef; state: PullRequestState; authors?: string[] }
	// The agent's own notes on the PR watches this message answers.
) & { notes?: string[]; /** A watch's own message, which nobody but the agent asked for. */ watch?: true };

/** Whether a message read as `automation` is a PR watch's own, so an orchestrator's chat keeps it a wake. */
export function isPullRequestWatch(automation: object | null): boolean {
	return automation !== null && "watch" in automation;
}

/** The login AO names a reviewer by when the forge gives none (a deleted account). */
export const UNKNOWN_REVIEWER = "unknown reviewer";

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields | undefined {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Fields : undefined;
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function positive(value: unknown): number | undefined {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function pullRequest(value: unknown): PullRequestRef | undefined {
	const pr = fields(value);
	const number = positive(pr?.number);
	if (!pr || number === undefined) return undefined;
	const title = text(pr.title);
	const url = text(pr.url);
	const repository = text(pr.repository);
	return { number, ...(title ? { title } : {}), ...(url ? { url } : {}), ...(repository ? { repository } : {}) };
}

// A pull request's own link: the URL without the query or fragment a review's
// or a comment's link adds.
const pullRequestLink = (url: string) => url.replace(/[?#].*$/, "").replace(/\/+$/, "").toLowerCase();

/**
 * Whether two references name the same pull request: the same number, in the
 * same repository when both say which (by name, else by link). A session can
 * hold pull requests in several repositories, and their numbers repeat.
 */
export function samePullRequest(a: PullRequestRef, b: PullRequestRef): boolean {
	if (a.number !== b.number) return false;
	if (a.repository && b.repository) return a.repository.toLowerCase() === b.repository.toLowerCase();
	if (a.url && b.url) return pullRequestLink(a.url) === pullRequestLink(b.url);
	return true;
}

function failedCheck(value: unknown): FailedCheck | undefined {
	const check = fields(value);
	const name = text(check?.name);
	if (!check || !name || (check.url !== undefined && typeof check.url !== "string")) return undefined;
	const url = text(check.url);
	return { name, ...(url ? { url } : {}) };
}

/**
 * The event a Cloud `chat.user_message` (or the steer that carried it) reports,
 * from its payload's `automation`; undefined for a message that reports none,
 * a kind this build does not know, or a malformed one. The message's text is
 * shown instead then.
 */
export function cloudPullRequestAutomation(value: unknown): PullRequestAutomation | undefined {
	const automation = fields(value);
	const pr = pullRequest(automation?.pullRequest);
	if (!automation || !pr) return undefined;
	const at = text(automation.at);
	switch (automation.kind) {
		case "merge_conflict":
			return { kind: "mergeConflict", pr };
		case "ci_failing": {
			// The event is the whole report: one check it cannot read leaves the
			// message's text, which names every check, to say it.
			const checks = Array.isArray(automation.checks) ? automation.checks.map(failedCheck) : [];
			if (checks.length === 0 || checks.some((check) => check === undefined)) return undefined;
			return { kind: "ciFailing", pr, checks: checks as FailedCheck[] };
		}
		case "review_comment": {
			const comment = fields(automation.comment);
			const author = text(comment?.author);
			const body = typeof comment?.body === "string" ? comment.body : undefined;
			if (!comment || !author || body === undefined) return undefined;
			const path = text(comment.path);
			const line = positive(comment.line);
			return {
				kind: "reviewComments", pr,
				comments: [{ author, body, ...(path ? { path } : {}), ...(line ? { line } : {}) }],
				...(at ? { at } : {}),
			};
		}
		case "changes_requested": {
			const review = fields(automation.review);
			if (!review || typeof review.body !== "string") return undefined;
			// A reviewer whose account is gone has no login. An event with no
			// author reads as AO's own reviewer, so it names the stand-in the
			// daemon and the control plane write for one.
			const author = text(review.author) ?? UNKNOWN_REVIEWER;
			return { kind: "changesRequested", pr, body: review.body, author, ...(at ? { at } : {}) };
		}
		default:
			return undefined;
	}
}

// AO Cloud's feedback prompts, whole, as the control plane writes them
// (scmFeedbackCandidates, ciFailureMessage). A session moved from AO Cloud
// brings them back in its agent's transcript, with no event beside them.
const CLOUD_MERGE_CONFLICT = /^There are merge conflicts on ([^\s#]+)#(\d+)\. Rebase onto the base branch and resolve them\.\nPR: (\S+)$/;
const CLOUD_CI_FAILURE = /^CI failure detected on ([^\s#]+)#(\d+)\. Inspect the failing checks, fix the cause, and push the correction\.((?:\n- [^\n]+)*)$/;
const CLOUD_CHECK_LINE = /^- (.+?)(?:: (https?:\/\/\S+))?$/;
const CLOUD_REVIEW_COMMENT = /^An unresolved review comment is on ([^\s#]+)#(\d+)\.\n\n([^\n]+):(\d+) \(@([^\n]+?)\):\n([\s\S]*?)(?:\n\nComment URL: (\S+))?\n\nAddress the feedback and push\.$/;
const CLOUD_CHANGES_REQUESTED = /^A changes-requested review from @([^\n]+?) is on ([^\s#]+)#(\d+)\.(?:\n\nReview body:\n([\s\S]*?))?(?:\n\nReview URL: (\S+))?\n\nAddress the requested changes and push\.$/;

/** A forge URL's pull request, without the review's or comment's fragment. */
function pullRequestURL(url: string | undefined): string | undefined {
	return url?.replace(/#.*$/, "") || undefined;
}

/**
 * The event an AO Cloud feedback prompt reports, read from its text; undefined
 * for any other text. Only for a message AO sent (an automation message): a
 * person's words that look like one are theirs.
 */
export function readCloudFeedbackText(raw: string): PullRequestAutomation | undefined {
	const text = raw.trim();
	const ref = (repository: string, number: string, url?: string): PullRequestRef => ({
		number: Number(number), repository, ...(url ? { url } : {}),
	});
	let match = CLOUD_MERGE_CONFLICT.exec(text);
	if (match) return { kind: "mergeConflict", pr: ref(match[1]!, match[2]!, match[3]) };
	match = CLOUD_CI_FAILURE.exec(text);
	if (match) {
		const checks = match[3]!.split("\n").filter(Boolean).flatMap((line): FailedCheck[] => {
			const check = CLOUD_CHECK_LINE.exec(line);
			return check ? [{ name: check[1]!, ...(check[2] ? { url: check[2] } : {}) }] : [];
		});
		return checks.length > 0 ? { kind: "ciFailing", pr: ref(match[1]!, match[2]!), checks } : undefined;
	}
	match = CLOUD_REVIEW_COMMENT.exec(text);
	if (match) {
		return {
			kind: "reviewComments", pr: ref(match[1]!, match[2]!, pullRequestURL(match[7])),
			comments: [{ path: match[3]!, line: Number(match[4]), author: match[5]!, body: match[6]!.trim() }],
		};
	}
	match = CLOUD_CHANGES_REQUESTED.exec(text);
	if (match) {
		return { kind: "changesRequested", pr: ref(match[2]!, match[3]!, pullRequestURL(match[5])), author: match[1]!, body: (match[4] ?? "").trim() };
	}
	return undefined;
}
