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
// A changes-requested review sent in the same message as its inline comments.
export type ReviewSummary = { author: string; body: string; url?: string; at?: string };

export type PullRequestAutomation =
	| { kind: "ciFailing"; pr: PullRequestRef; checks: FailedCheck[] }
	// `at` is when the event happened on the forge; absent when AO does not know it.
	// `reviews` is present only when the message carried changes-requested reviews.
	| { kind: "reviewComments"; pr: PullRequestRef; comments: ReviewComment[]; at?: string; reviews?: ReviewSummary[] }
	| { kind: "changesRequested"; pr: PullRequestRef; author?: string; body: string; at?: string }
	| { kind: "mergeConflict"; pr: PullRequestRef };

/** The login AO names a reviewer by when the forge gives none (a deleted account). */
export const UNKNOWN_REVIEWER = "unknown reviewer";

// A GitHub or GitLab login, or the daemon's stand-in. Never markup.
const REVIEW_LOGIN = String.raw`[\w.-]+(?:\[bot\])?|${UNKNOWN_REVIEWER}`;
const REVIEW_SUMMARY = new RegExp(String.raw`^Changes-requested review from @(${REVIEW_LOGIN})(?:, submitted at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z))?:$`);
const REVIEW_URL = /^ {3}Review URL: (\S+)$/;
const REVIEW_ID = /^ {3}Review ID: /;

/**
 * The changes-requested reviews AO's review-comments message carries before
 * comment 1, when lifecycle sends a review together with its inline comments.
 * Each is a header line, its body quoted line by line with "> " (lifecycle's
 * writeReviewSummary), then its URL and ID indented like a comment's. Only the
 * quoting marks body text, so a body cannot open another review or end the
 * section early; the section ends at the first line that is none of these,
 * comment 1's heading. Shared so the desktop and mobile timelines read them alike.
 */
export function readReviewSummaries(text: string): ReviewSummary[] {
	const reviews: { summary: ReviewSummary; body: string[] }[] = [];
	for (const line of text.slice(text.indexOf("\n") + 1).split("\n")) {
		const header = REVIEW_SUMMARY.exec(line);
		const current = reviews.at(-1);
		if (header) {
			reviews.push({ summary: { author: header[1]!, body: "", ...(header[2] ? { at: header[2] } : {}) }, body: [] });
		} else if (current && (line === ">" || line.startsWith("> "))) {
			current.body.push(line.slice(2));
		} else if (current && REVIEW_URL.test(line)) {
			current.summary.url = REVIEW_URL.exec(line)![1];
		} else if (current && REVIEW_ID.test(line)) {
			// The ID names the review on the forge; the URL is what a reader opens.
		} else if (line.trim() !== "") {
			break;
		}
	}
	return reviews.map(({ summary, body }) => ({ ...summary, body: body.join("\n").trim() }));
}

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
